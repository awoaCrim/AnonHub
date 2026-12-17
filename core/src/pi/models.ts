import type {
  JSONSchema7,
  LanguageModelV3,
  LanguageModelV3FunctionTool,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3ToolResultOutput,
  LanguageModelV3Usage,
  SharedV3ProviderMetadata,
} from "@ai-sdk/provider";
import type {
  AssistantMessage,
  AssistantMessageEventStream,
  JsonObject,
  Message,
  Model,
  Provider,
  SimpleStreamOptions,
  StopReason,
  TranscriptContext,
  Usage,
} from "@earendil-works/pi-ai";
import { createDiagnostic, type AgentDiagnostic } from "@yesimbot/agent-runtime";
import { systemClock, type Clock } from "@yesimbot/foundation";

import type { PiModules } from "./runtime.js";

type PiAi = PiModules["ai"];

/** The pi API of Core's models: requests go through the AI SDK model Core resolved, with its middleware. */
export const CORE_API = "yesimbot-ai-sdk";

/** The pi provider of Core's models. */
export const CORE_PROVIDER = "yesimbot";

/** The output size pi assumes for a model whose entry sets none. */
const CATALOG_OUTPUT_TOKENS = 32_768;

/** One of Core's chat models as pi lists it. */
export interface CoreModel {
  /** Core's full model ID (`provider/model`), pi's model ID. */
  readonly id: string;
  readonly contextWindow: number;
  /** The most one answer may write, when the model's entry says so; otherwise the provider decides. */
  readonly maxTokens?: number;
  readonly images: boolean;
}

export interface CoreModelSource {
  /** The models a request may name. */
  models(): readonly CoreModel[];
  /** The AI SDK model to call; `sessionId` is the pi conversation's provider identity. */
  resolve(id: string, sessionId: string | undefined): LanguageModelV3;
  /** A request of model `id` failed: Core's classification of it (`createDiagnostic`). */
  failed?(id: string, diagnostic: AgentDiagnostic): void;
}

/** Turns AI SDK stream parts into pi events on one assistant message. */
class PartReader {
  private readonly blocks = new Map<string, number>();
  private readonly inputs = new Map<string, string>();
  constructor(
    private readonly message: AssistantMessage,
    private readonly events: AssistantMessageEventStream,
  ) {}

  /** Returns the error a part reports. */
  read(part: LanguageModelV3StreamPart): unknown {
    const message = this.message;
    const partial = message;
    switch (part.type) {
      case "text-start":
      case "reasoning-start": {
        const text = part.type === "text-start";
        const index = message.content.push(text ? { type: "text", text: "" } : { type: "thinking", thinking: "" }) - 1;
        this.blocks.set(key(part.type, part.id), index);
        this.sign(index, part.providerMetadata);
        this.events.push({ type: text ? "text_start" : "thinking_start", contentIndex: index, partial });
        return undefined;
      }
      case "text-delta":
      case "reasoning-delta": {
        const text = part.type === "text-delta";
        const index = this.open(text ? "text-start" : "reasoning-start", part.id);
        const block = message.content[index]!;
        if (block.type === "text") block.text += part.delta;
        else if (block.type === "thinking") block.thinking += part.delta;
        this.sign(index, part.providerMetadata);
        this.events.push({ type: text ? "text_delta" : "thinking_delta", contentIndex: index, delta: part.delta, partial });
        return undefined;
      }
      case "text-end":
      case "reasoning-end": {
        const text = part.type === "text-end";
        const index = this.open(text ? "text-start" : "reasoning-start", part.id);
        this.sign(index, part.providerMetadata);
        this.end(index);
        this.blocks.delete(key(text ? "text-start" : "reasoning-start", part.id));
        return undefined;
      }
      case "tool-input-start": {
        const index = message.content.push({ type: "toolCall", id: part.id, name: part.toolName, arguments: {} }) - 1;
        this.blocks.set(key("tool", part.id), index);
        this.inputs.set(part.id, "");
        this.events.push({ type: "toolcall_start", contentIndex: index, partial });
        return undefined;
      }
      case "tool-input-delta": {
        const index = this.blocks.get(key("tool", part.id));
        if (index === undefined) return undefined;
        this.inputs.set(part.id, (this.inputs.get(part.id) ?? "") + part.delta);
        this.events.push({ type: "toolcall_delta", contentIndex: index, delta: part.delta, partial });
        return undefined;
      }
      case "tool-call": {
        if (part.providerExecuted) return undefined;
        let index = this.blocks.get(key("tool", part.toolCallId));
        if (index === undefined) {
          index = message.content.push({ type: "toolCall", id: part.toolCallId, name: part.toolName, arguments: {} }) - 1;
          this.events.push({ type: "toolcall_start", contentIndex: index, partial });
        }
        this.blocks.delete(key("tool", part.toolCallId));
        const call = message.content[index]!;
        if (call.type !== "toolCall") return undefined;
        call.name = part.toolName;
        const parsed = parseArguments(part.input);
        call.arguments = parsed.arguments;
        if (parsed.error) call.argumentsError = parsed.error;
        if (part.providerMetadata) call.thoughtSignature = JSON.stringify(part.providerMetadata);
        this.events.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial });
        return undefined;
      }
      case "response-metadata":
        if (part.id) message.responseId = part.id;
        if (part.modelId) message.responseModel = part.modelId;
        return undefined;
      case "finish":
        message.usage = piUsage(part.usage);
        message.rawStopReason = part.finishReason.raw ?? part.finishReason.unified;
        message.stopReason =
          part.finishReason.unified === "tool-calls"
            ? "toolUse"
            : part.finishReason.unified === "length"
              ? "length"
              : part.finishReason.unified === "error"
                ? "error"
                : "stop";
        if (message.stopReason === "error") return new Error(message.rawStopReason || "model finished with an error");
        return undefined;
      case "error":
        return part.error;
      default:
        return undefined;
    }
  }

  /** Ends blocks the model left open. */
  close() {
    for (const [name, index] of this.blocks) if (!name.startsWith("tool:")) this.end(index);
    this.blocks.clear();
  }

  private open(start: "text-start" | "reasoning-start", id: string): number {
    const known = this.blocks.get(key(start, id));
    if (known !== undefined) return known;
    this.read({ type: start, id });
    return this.blocks.get(key(start, id))!;
  }

  private end(index: number) {
    const block = this.message.content[index]!;
    if (block.type === "text") this.events.push({ type: "text_end", contentIndex: index, content: block.text, partial: this.message });
    else if (block.type === "thinking") this.events.push({ type: "thinking_end", contentIndex: index, content: block.thinking, partial: this.message });
  }

  /** Provider metadata (signatures, item IDs) travels in pi's opaque signature fields, for the next request. */
  private sign(index: number, metadata: SharedV3ProviderMetadata | undefined) {
    if (!metadata) return;
    const block = this.message.content[index]!;
    if (block.type === "text") block.textSignature = JSON.stringify(metadata);
    else if (block.type === "thinking") block.thinkingSignature = JSON.stringify(metadata);
  }
}

/**
 * Core's models as a pi-ai provider. Each request calls the AI SDK model Core resolved, so a connection's protocol, its
 * fixes for gateways (DSML tool calls, reasoning origin, request diagnostics), privacy masking and usage events stay the
 * same as in the main conversation. Thinking levels are the model entry's: pi's reasoning option is not used.
 */
export function coreModelProvider(source: CoreModelSource, ai: PiAi, clock: Clock = systemClock()): Provider {
  const stream = (model: Model<string>, context: TranscriptContext, options?: SimpleStreamOptions) => {
    const maxTokens = source.models().find((entry) => entry.id === model.id)?.maxTokens;
    // pi always asks for its catalog's output size; Core sends one only where the model's entry sets it.
    const { maxTokens: _catalog, ...rest } = options ?? {};
    return streamCoreModel(
      ai,
      source.resolve(model.id, options?.sessionId),
      model,
      context,
      { ...rest, ...(maxTokens ? { maxTokens } : {}) },
      (diagnostic) => source.failed?.(model.id, diagnostic),
      clock,
    );
  };
  return {
    id: CORE_PROVIDER,
    name: "YesImBot",
    auth: { apiKey: { name: "YesImBot", resolve: async () => ({ auth: {} }) } },
    getModels: () => source.models().map(piModel),
    stream: (model, context, options) => stream(model, context, options as SimpleStreamOptions | undefined),
    streamSimple: stream,
  };
}

/** One request to an AI SDK model, as pi's event stream. */
export function streamCoreModel(
  ai: PiAi,
  language: LanguageModelV3,
  model: Model<string>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
  failed?: (diagnostic: AgentDiagnostic) => void,
  clock: Clock = systemClock(),
): AssistantMessageEventStream {
  const events = ai.createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "pending",
    timestamp: clock.now(),
  };
  void (async () => {
    try {
      const { system, prompt, tools } = toPrompt(ai, context);
      const { stream } = await language.doStream({
        prompt: system ? [{ role: "system", content: system }, ...prompt] : prompt,
        ...(tools.length ? { tools } : {}),
        ...(tools.length && options?.toolChoice ? { toolChoice: { type: options.toolChoice } } : {}),
        ...(options?.maxTokens ? { maxOutputTokens: options.maxTokens } : {}),
        ...(options?.temperature === undefined ? {} : { temperature: options.temperature }),
        ...(options?.signal ? { abortSignal: options.signal } : {}),
      });
      events.push({ type: "start", partial: message });
      const reader = new PartReader(message, events);
      for await (const part of stream as unknown as AsyncIterable<LanguageModelV3StreamPart>) {
        const failure = reader.read(part);
        if (failure !== undefined) throw failure;
      }
      reader.close();
      if (message.stopReason === "pending") message.stopReason = message.content.some((item) => item.type === "toolCall") ? "toolUse" : "stop";
      const reason = message.stopReason as Extract<StopReason, "stop" | "length" | "toolUse">;
      events.push({ type: "done", reason, message });
    } catch (error) {
      const aborted = options?.signal?.aborted === true;
      message.stopReason = aborted ? "aborted" : "error";
      // Only Core's classification is kept: provider bodies and request values never reach the transcript. Its kind and
      // status stay readable for pi's retry and overflow checks.
      const diagnostic = createDiagnostic(error);
      if (!aborted) failed?.(diagnostic);
      message.errorMessage = diagnostic.modelFailure
        ? `${diagnostic.message} [${diagnostic.modelFailure}${diagnostic.status ? ` ${diagnostic.status}` : ""}]`
        : errorText(error);
      events.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
    }
  })();
  return events;
}

/** pi's transcript as an AI SDK prompt: the current system prompt and tools, and the messages after it. */
export function toPrompt(ai: PiAi, context: TranscriptContext): { system?: string; prompt: LanguageModelV3Prompt; tools: LanguageModelV3FunctionTool[] } {
  const collapsed = ai.collapseSystemMessages(context);
  const lead = ai.getInitialSystemMessage(collapsed.messages);
  const tools = ai.getCurrentTools(context.messages).map((tool): LanguageModelV3FunctionTool => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters as JSONSchema7,
  }));
  const prompt: LanguageModelV3Message[] = [];
  for (const message of collapsed.messages) {
    const next = toMessage(message);
    if (!next) continue;
    const last = prompt.at(-1);
    // Results of one round go in one tool message.
    if (next.role === "tool" && last?.role === "tool") last.content.push(...next.content);
    else prompt.push(next);
  }
  const system = lead ? ai.getSystemMessageText(lead) : "";
  return { ...(system ? { system } : {}), prompt, tools };
}

/** Messages as plain text for a summary request: who said what, the calls and their results; images as a mark. */
export function transcriptOf(messages: readonly Message[]): string {
  const parts = (content: string | readonly { type: string; text?: string }[]) =>
    typeof content === "string" ? content : content.map((part) => (part.type === "text" ? (part.text ?? "") : part.type === "image" ? "[图片]" : "")).join("");
  return messages
    .map((message) => {
      if (message.role === "user") return `用户：${parts(message.content)}`;
      if (message.role === "toolResult") return `工具结果（${message.toolName}${message.isError ? "，出错" : ""}）：${parts(message.content)}`;
      if (message.role !== "assistant") return parts(message.content);
      return message.content
        .map((part) => (part.type === "text" ? `助手：${part.text}` : part.type === "toolCall" ? `调用 ${part.name}：${JSON.stringify(part.arguments)}` : ""))
        .filter(Boolean)
        .join("\n");
    })
    .filter(Boolean)
    .join("\n\n");
}

function piModel(model: CoreModel): Model<string> {
  return {
    id: model.id,
    name: model.id,
    api: CORE_API,
    provider: CORE_PROVIDER,
    baseUrl: "",
    reasoning: false,
    input: model.images ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: model.contextWindow,
    // pi's own accounting (compaction reserve); requests send the entry's limit only.
    maxTokens: model.maxTokens ?? CATALOG_OUTPUT_TOKENS,
  };
}

function key(kind: string, id: string) {
  return `${kind === "tool" ? "tool" : kind}:${id}`;
}

function toMessage(message: Message): LanguageModelV3Message | undefined {
  switch (message.role) {
    case "system":
      return undefined;
    case "user": {
      const parts = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
      return {
        role: "user",
        content: parts.map((part) => (part.type === "text" ? { type: "text", text: part.text } : { type: "file", data: part.data, mediaType: part.mimeType })),
      };
    }
    case "assistant": {
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        // A failed answer keeps only what is safe to send again: its text.
        const text = message.content.flatMap((part) => (part.type === "text" && part.text ? [{ type: "text" as const, text: part.text }] : []));
        return text.length ? { role: "assistant", content: text } : undefined;
      }
      const content = message.content.flatMap((part): Extract<LanguageModelV3Message, { role: "assistant" }>["content"] => {
        if (part.type === "text") return part.text ? [{ type: "text", text: part.text, ...options(part.textSignature) }] : [];
        if (part.type === "thinking") return [{ type: "reasoning", text: part.thinking, ...options(part.thinkingSignature) }];
        return [{ type: "tool-call", toolCallId: part.id, toolName: part.name, input: part.arguments, ...options(part.thoughtSignature) }];
      });
      return content.length ? { role: "assistant", content } : undefined;
    }
    case "toolResult":
      return { role: "tool", content: [{ type: "tool-result", toolCallId: message.toolCallId, toolName: message.toolName, output: toolOutput(message) }] };
  }
}

function toolOutput(message: Extract<Message, { role: "toolResult" }>): LanguageModelV3ToolResultOutput {
  const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  if (message.content.every((part) => part.type === "text")) return { type: message.isError ? "error-text" : "text", value: text };
  return {
    type: "content",
    // As Core's own tools give images (`toModelOutput`), which the gateways' fixes expect.
    value: message.content.map((part) =>
      part.type === "text" ? { type: "text", text: part.text } : { type: "image-data", data: part.data, mediaType: part.mimeType },
    ),
  };
}

function options(signature: string | undefined): { providerOptions?: SharedV3ProviderMetadata } {
  if (!signature) return {};
  try {
    const parsed: unknown = JSON.parse(signature);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { providerOptions: parsed as SharedV3ProviderMetadata } : {};
  } catch {
    return {};
  }
}

function parseArguments(input: string): { arguments: JsonObject; error?: string } {
  try {
    const parsed: unknown = JSON.parse(input || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { arguments: parsed as JsonObject };
  } catch {
    // reported below
  }
  return { arguments: {}, error: `参数不是 JSON 对象：${input.slice(0, 2000)}` };
}

function piUsage(usage: LanguageModelV3Usage): Usage {
  const cacheRead = usage.inputTokens.cacheRead ?? 0;
  const cacheWrite = usage.inputTokens.cacheWrite ?? 0;
  const input = usage.inputTokens.noCache ?? Math.max(0, (usage.inputTokens.total ?? 0) - cacheRead - cacheWrite);
  const output = usage.outputTokens.total ?? 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(usage.outputTokens.reasoning === undefined ? {} : { reasoning: usage.outputTokens.reasoning }),
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : JSON.stringify(error);
}
