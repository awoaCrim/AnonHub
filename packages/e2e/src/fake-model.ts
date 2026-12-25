import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type ToolCall = { readonly name: string; readonly input: Record<string, unknown> };

/** What the fake model answers: tool calls, or plain text. */
export type ModelStep = { readonly toolCalls: readonly ToolCall[] } | { readonly text: string };

/** May wait, as a slow model does: the host can abort the request meanwhile. */
export type ModelScript = (request: ModelRequest) => ModelStep | Promise<ModelStep>;

/** One request the host made to the model service, OpenAI Chat Completions format. */
export interface ModelRequest {
  readonly model: string;
  readonly stream: boolean;
  readonly messages: ReadonlyArray<{ role: string; content?: unknown; tool_calls?: Array<{ function: { name: string; arguments: string } }> }>;
  readonly tools: ReadonlyArray<{ function: { name: string; parameters?: { properties?: Record<string, unknown> } } }>;
  /** Everything the model was shown, as one string, for `toContain` checks. */
  readonly prompt: string;
}

/**
 * An OpenAI-compatible model service on loopback. By default it answers every conversation turn by sending `reply`
 * once through `send_message`, which ends the turn; tests replace `script` for other behaviour.
 */
export class FakeModel {
  readonly requests: ModelRequest[] = [];
  script: ModelScript = replyOnce("好的");
  /** The input size every answer reports as its usage (what Magic Context measures against its trigger). */
  promptTokens = 10;
  /** Tool call IDs stay unique for the server's lifetime, as real providers' are. */
  private callCounter = 0;
  private constructor(
    private readonly server: Server,
    readonly url: string,
  ) {}

  static async start(): Promise<FakeModel> {
    let model!: FakeModel;
    const server = createServer((request, response) => void model.handle(request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    model = new FakeModel(server, `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`);
    return model;
  }

  /** Requests from conversation turns (they offer `send_message`), not background helpers. */
  turns(): ModelRequest[] {
    return this.requests.filter((request) => request.tools.some((tool) => tool.function.name === "send_message"));
  }

  /**
   * The prompt of the first conversation-turn request whose current message starts with `text`. The previous turn's
   * last step can still arrive after its reply, so a turn is told apart by its message, never by position.
   */
  promptFor(text: string): string | undefined {
    return this.turnsFor(text)[0]?.prompt;
  }

  /** The conversation-turn requests whose current message starts with `text`, in order. */
  turnsFor(text: string): ModelRequest[] {
    return this.turns().filter((turn) => currentMessage(turn).includes(`]\n${text}`));
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    request.setEncoding("utf8");
    let body = "";
    for await (const chunk of request) body += String(chunk);
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      response.writeHead(404, { "content-type": "application/json" }).end('{"error":{"message":"not found"}}');
      return;
    }
    const parsed = JSON.parse(body) as { model: string; stream?: boolean; messages: ModelRequest["messages"]; tools?: ModelRequest["tools"] };
    const entry: ModelRequest = {
      model: parsed.model,
      stream: !!parsed.stream,
      messages: parsed.messages,
      tools: parsed.tools ?? [],
      prompt: JSON.stringify(parsed.messages),
    };
    this.requests.push(entry);
    let step: ModelStep;
    try {
      step = viaCodeMode(entry, await this.script(entry));
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: String(error) } }));
      return;
    }
    // The host gave up on this request (its turn was interrupted) while the script waited.
    if (response.destroyed) return;
    const id = `chatcmpl-${this.requests.length}`;
    const usage = { prompt_tokens: this.promptTokens, completion_tokens: 5, total_tokens: this.promptTokens + 5 };
    const toolCalls =
      "toolCalls" in step
        ? step.toolCalls.map((call, index) => ({
            index,
            id: `call_${++this.callCounter}`,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.input) },
          }))
        : undefined;
    const finish = toolCalls ? "tool_calls" : "stop";
    if (!entry.stream) {
      const message = toolCalls
        ? { role: "assistant", content: null, tool_calls: toolCalls.map(({ index: _index, ...call }) => call) }
        : { role: "assistant", content: (step as { text: string }).text };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ id, object: "chat.completion", created: 1, model: parsed.model, choices: [{ index: 0, message, finish_reason: finish }], usage }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
      response.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: parsed.model, choices, ...extra })}\n\n`);
    chunk([
      {
        index: 0,
        delta: toolCalls ? { role: "assistant", content: null, tool_calls: toolCalls } : { role: "assistant", content: (step as { text: string }).text },
        finish_reason: null,
      },
    ]);
    chunk([{ index: 0, delta: {}, finish_reason: finish }], { usage });
    response.end("data: [DONE]\n\n");
  }
}

/**
 * Every tool a request lets the model use: those it may call itself, and those its code mode scripts call (a 子 bot's
 * system prompt lists them in its `codemode` section).
 */
export function callableTools(request: ModelRequest): string[] {
  const system = request.messages.flatMap((message) => (message.role === "system" && typeof message.content === "string" ? [message.content] : [])).join("\n");
  const named =
    /Tools scripts can call: ([^\n]*)/
      .exec(system)?.[1]
      ?.split(",")
      .map((name) => name.trim())
      .filter(Boolean) ?? [];
  // The rest are declared in full, each under a heading of its name.
  const scripted = [...[...system.matchAll(/^### `([^`]+)`/gm)].map((match) => match[1]!), ...named];
  return [...request.tools.map((tool) => tool.function.name).filter((name) => name !== "codemode"), ...scripted];
}

/** Whether the model called `name` in this request's history, itself or from a code mode script. */
export function calledTool(request: ModelRequest, name: string): boolean {
  return request.messages.some((message) =>
    (message.tool_calls ?? []).some(
      (call) => call.function.name === name || (call.function.name === "codemode" && call.function.arguments.includes(`tools[\\"${name}\\"]`)),
    ),
  );
}

/**
 * Scripts write calls the way a model without code mode makes them: where the request offers code mode, a call of a
 * tool it does not offer becomes a script that calls that tool and returns its value.
 */
function viaCodeMode(request: ModelRequest, step: ModelStep): ModelStep {
  const offered = new Set(request.tools.map((tool) => tool.function.name));
  if (!("toolCalls" in step) || !offered.has("codemode")) return step;
  return {
    toolCalls: step.toolCalls.map((call) =>
      offered.has(call.name) ? call : { name: "codemode", input: { code: `return await tools[${JSON.stringify(call.name)}](${JSON.stringify(call.input)});` } },
    ),
  };
}

/** The input that started this turn, as the model saw it (the user message the request's `[CURRENT_MESSAGE id=…]` names). */
export function currentMessage(request: ModelRequest): string {
  const index = currentIndex(request);
  if (index < 0) return "";
  const content = request.messages[index]!.content;
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

/** Whether the tool `name` was already called after the input that started this turn. */
export function calledThisTurn(request: ModelRequest, name: string): boolean {
  const start = currentIndex(request);
  return request.messages.some(
    (message, index) => index > start && message.role === "assistant" && (message.tool_calls ?? []).some((call) => call.function.name === name),
  );
}

/** Whether `send_message` was already called after the input that started this turn. */
export function sentThisTurn(request: ModelRequest): boolean {
  return calledThisTurn(request, "send_message");
}

/**
 * Sends `text` once per turn, which ends it. Picks the `send_message` shape the host offers: chat platforms take
 * `parts`, the web chat takes `messages`.
 */
export function replyOnce(text: string | ((request: ModelRequest) => string)): ModelScript {
  return (request) => {
    // The host appends reminders after tool results, so the last message says nothing about progress.
    if (sentThisTurn(request)) return { toolCalls: [{ name: "finish", input: {} }] };
    const send = request.tools.find((tool) => tool.function.name === "send_message");
    if (!send) return { text: "摘要" };
    const value = typeof text === "function" ? text(request) : text;
    const properties = send.function.parameters?.properties ?? {};
    return {
      toolCalls: [
        { name: "send_message", input: "messages" in properties ? { messages: [value], done: true } : { parts: [{ kind: "text", text: value }], done: true } },
      ],
    };
  };
}

/** Calls `name` once this turn, then sends back what it returned, which ends it. */
export function callThenReport(name: string, input: (request: ModelRequest) => Record<string, unknown>): ModelScript {
  return (request) => {
    if (!request.tools.some((tool) => tool.function.name === "send_message")) return { text: "摘要" };
    if (!calledThisTurn(request, name)) return { toolCalls: [{ name, input: input(request) }] };
    if (sentThisTurn(request)) return { toolCalls: [{ name: "finish", input: {} }] };
    const result = request.messages.filter((message) => message.role === "tool").pop()?.content;
    return { toolCalls: [{ name: "send_message", input: { messages: [typeof result === "string" ? result : JSON.stringify(result)], done: true } }] };
  };
}

function currentIndex(request: ModelRequest): number {
  const text = (index: number) => {
    const content = request.messages[index]!.content;
    if (typeof content === "string") return content;
    return Array.isArray(content) ? content.map((part: { text?: unknown }) => (typeof part.text === "string" ? part.text : "")).join("") : "";
  };
  const ids = request.messages.flatMap((_, index) => [...text(index).matchAll(/\[CURRENT_MESSAGE id=("(?:[^"\\]|\\.)*")\]/g)].map((match) => match[1]!));
  const id = ids.at(-1);
  if (!id) return -1;
  for (let index = request.messages.length - 1; index >= 0; index--) {
    if (request.messages[index]!.role === "user" && text(index).startsWith("[time=") && text(index).includes(` id=${id}]\n`)) return index;
  }
  return -1;
}
