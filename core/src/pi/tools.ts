import { asSchema, safeValidateTypes, type ToolResultOutput } from "@ai-sdk/provider-utils";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { Extension, ToolExecutionResult, ToolRegistration } from "@earendil-works/pi-durable";
import {
  createAgentChannel,
  createMemoryStorage,
  createPluginHost,
  createStateManager,
  mergedObjectSchema,
  type AgentMessage,
  type AgentPlugin,
  type AgentTool,
  type AgentToolExecuteContext,
  type ToolHookContext,
} from "@yesimbot/agent-runtime";
import { isComputerTool } from "@yesimbot/contracts/tools";
import type { JSONSchema7, LanguageModel } from "ai";
import { z } from "zod/v4";

import { COMMAND_DESCRIPTION } from "../tools/command-description.js";
import { loadPi } from "./runtime.js";

/** What Core's tools run with on pi: whose runtime they act in, and the messages they authorize by. */
export interface CoreToolsOptions {
  /** Keys a tool's operations (a desktop's holder, idempotency keys): `task-<id>` for a task. */
  readonly runtimeId: string;
  /** The task's model: plugins read it (the computer tools: how screen coordinates are given); none may switch it. */
  readonly model: LanguageModel;
  readonly plugins: readonly AgentPlugin[];
  readonly tools: readonly AgentTool[];
  /** Core's boundary, after every plugin's filter and before every plugin's `beforeToolCall`. */
  readonly boundary?: Pick<AgentPlugin, "filterTools" | "beforeToolCall">;
  /** The identity carriers and context the tools authorize by, as `messages` of their execution. */
  messages(): readonly AgentMessage[];
  /** Ends every call under way at once, besides pi's own abort (a cancelled task). */
  readonly signal?: AbortSignal;
  /** A call passed every check and runs now. */
  started?(callId: string, tool: string, input: unknown): void;
  /** A call ended (refused calls too), with what its caller got. */
  ended?(callId: string, tool: string, input: unknown, output: unknown, failed: boolean): Promise<void>;
  /** A tool threw; `message` is its error. */
  failed?(tool: string, message: string): void;
  /** A call pi refused before it ran because its arguments break the tool's schema, with what the model sent. */
  invalid?(tool: string, args: unknown, message: string): void;
}

/** The workspace's files, which most work reads and writes one at a time, like the computer's tools. */
const EVERYDAY_TOOLS = new Set(["read_file", "write_file", "edit_file", "list_files"]);

/** Whether a worker is offered a tool by itself: with only the picture tools offered, it reached for the screen where a command would do. */
const everyday = (name: string) => isComputerTool(name) || EVERYDAY_TOOLS.has(name);

/** Core's tools as one pi extension, and the system prompt their plugins append. */
export interface CoreTools {
  readonly extension: Extension;
  readonly tools: readonly ToolRegistration[];
  /**
   * Tools the model may call itself as well as from a script: those that end a run (a nested call's `terminate` does not
   * apply), those whose result the model must see as images, and the computer's and the files' (`everyday`).
   */
  readonly direct: readonly ToolRegistration[];
  readonly prompt: string;
  stop(): Promise<void>;
}

/**
 * Core's plugins and tools on pi. The plugins start once, their tools are filtered once, and each call runs the same
 * pipeline as in the main conversation: Core's input validation (defaults and transforms included), the plugins'
 * `beforeToolCall` (block or replace), the tool, then their `afterToolCall`. Code mode's nested calls take the same
 * path. Request-level hooks (`prepareStep`, `transformMessages`) do not apply: pi builds the requests.
 */
export async function coreTools(name: string, options: CoreToolsOptions): Promise<CoreTools> {
  const { defineExtension, defineTool, hook, ToolTask } = (await loadPi()).durable;
  const storage = createMemoryStorage();
  const channel = createAgentChannel();
  const state = createStateManager({ storage });
  const runtime = { id: options.runtimeId, channel, state, storage, getModel: () => options.model, setModel: () => unavailable() };
  const host = createPluginHost({ plugins: options.plugins, runtime });
  await host.init({ baseTools: [...options.tools] });
  const base = { runtime: { id: options.runtimeId }, channel, state };
  const filterContext = { ...base, turnId: "", stepNumber: 0, messages: options.messages() };
  let admitted = await host.helpers.filterTools([...host.stableTools], filterContext);
  admitted = (await options.boundary?.filterTools?.(admitted, filterContext)) ?? admitted;
  const prompt = host.stablePromptBlocks
    .map((block) => (typeof block.content === "string" ? block.content : ""))
    .filter(Boolean)
    .join("\n\n");

  const run = async (tool: AgentTool, args: unknown, callId: string, turnId: string, piSignal: AbortSignal | undefined): Promise<ToolExecutionResult> => {
    const signals = [piSignal, options.signal].filter((item) => item !== undefined);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const hookContext: ToolHookContext = { ...base, turnId, ...(signal ? { signal } : {}), messages: options.messages() };
    const parsed = await safeValidateTypes({ value: args, schema: tool.inputSchema });
    if (!parsed.success) return failure(`参数不符合工具定义：${parsed.error.message}`);
    const call = { toolCallId: callId, toolName: tool.name, args: parsed.value };
    let decision = await host.helpers.beforeToolCall({ type: "allow" }, call, hookContext);
    if (decision.type !== "block")
      decision =
        (await options.boundary?.beforeToolCall?.({ ...call, args: decision.type === "replace" ? decision.args : call.args }, hookContext)) ?? decision;
    if (decision.type === "block") {
      await options.ended?.(callId, tool.name, parsed.value, decision.reason, true);
      return failure(decision.reason);
    }
    const input = decision.type === "replace" ? decision.args : parsed.value;
    options.started?.(callId, tool.name, input);
    const execution: AgentToolExecuteContext = {
      toolCallId: callId,
      messages: options.messages(),
      ...(signal ? { abortSignal: signal } : {}),
      runtime: { id: options.runtimeId },
      channel,
      state,
      storage,
      turnId,
      invokeTool: async (target, targetArgs) => {
        const other = byName.get(target);
        if (!other || other === tool) throw new Error("tool_delegate_denied");
        const result = await run(other, targetArgs, `${callId}.delegate.${target}`, turnId, signal);
        if (result.isError) throw new Error(text(result.output));
        return result.structuredOutput;
      },
    };
    let output: unknown;
    let isError = false;
    try {
      output = await untilAborted(Promise.resolve(tool.execute(input, execution)), signal);
    } catch (error) {
      output = error instanceof Error ? error.message : String(error);
      isError = true;
      options.failed?.(tool.name, output as string);
    }
    const after = await host.helpers.afterToolCall({ ...call, args: input, result: output, isError }, hookContext);
    await options.ended?.(callId, tool.name, input, after.result, after.isError);
    if (after.isError) return failure(typeof after.result === "string" ? after.result : JSON.stringify(after.result));
    return {
      output: await modelOutput(tool, callId, input, after.result),
      structuredOutput: jsonValue(after.result),
      // A terminal tool (a task's report) that accepted its input ends the run.
      ...(ends(tool, input, after.result) ? { control: { terminate: true } } : {}),
    };
  };

  const byName = new Map(admitted.map((tool) => [tool.name, tool]));
  const registrations: ToolRegistration[] = [];
  for (const tool of admitted) {
    if (typeof tool.execute !== "function") continue;
    registrations.push(
      defineTool({
        name: tool.name,
        description: tool.description ?? "",
        parameters: mergedObjectSchema(await parametersOf(tool.inputSchema)) as object,
        // Programs (code mode scripts) get the tool's own value, not its text.
        structuredOutputSchema: {},
        ...(tool.concurrent ? {} : { executionMode: "sequential" as const }),
        execute: (args, api, context: Context) => run(tool, args, api.callId, String(api.conversationId), context.abortSignal),
      }) as unknown as ToolRegistration,
    );
  }
  const direct = new Set(
    admitted.filter((tool) => tool.terminal !== undefined || tool.toModelOutput !== undefined || everyday(tool.name)).map((tool) => tool.name),
  );
  return {
    extension: defineExtension({
      name,
      tools: registrations,
      hooks: [
        hook(ToolTask, {
          afterTool: (call, result) => {
            if (byName.has(call.name) && result.diagnostics?.some((item) => item.code === "invalid_arguments"))
              options.invalid?.(call.name, call.arguments, text(result.output));
            return undefined;
          },
        }),
      ],
    }),
    tools: registrations,
    direct: registrations.filter((tool) => direct.has(tool.name)),
    prompt,
    stop: () => host.stop(),
  };
}

/** A call's result, or its end as an error once `signal` aborts; a tool that ignores the signal finishes unseen. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function ends(tool: AgentTool, input: unknown, output: unknown): boolean {
  try {
    return tool.terminal === true || (typeof tool.terminal === "function" && tool.terminal(input, output));
  } catch {
    return false;
  }
}

function unavailable(): never {
  throw new Error("A task's plugins cannot switch its model on pi.");
}

function failure(message: string): ToolExecutionResult {
  return { output: [{ type: "text", text: message }], isError: true };
}

function text(output: ToolExecutionResult["output"]): string {
  return (output ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/** What the model sees of a result: the tool's own projection, its text, or its value as JSON. */
async function modelOutput(tool: AgentTool, toolCallId: string, input: unknown, output: unknown): Promise<(TextContent | ImageContent)[]> {
  if (tool.toModelOutput) return fromToolResultOutput(await tool.toModelOutput({ toolCallId, input, output }));
  return [{ type: "text", text: typeof output === "string" ? output : JSON.stringify(output ?? null) }];
}

function fromToolResultOutput(output: ToolResultOutput): (TextContent | ImageContent)[] {
  switch (output.type) {
    case "text":
    case "error-text":
      return [{ type: "text", text: output.value }];
    case "json":
    case "error-json":
      return [{ type: "text", text: JSON.stringify(output.value) }];
    case "execution-denied":
      return [{ type: "text", text: output.reason ?? "execution denied" }];
    case "content":
      return output.value.flatMap((part): (TextContent | ImageContent)[] => {
        if (part.type === "text") return [{ type: "text", text: part.text }];
        if ((part.type === "file-data" || part.type === "image-data") && part.mediaType.startsWith("image/"))
          return [{ type: "image", data: part.data, mimeType: part.mediaType }];
        return [];
      });
  }
}

/** A tool's value as JSON, for programs; `undefined` becomes null. */
function jsonValue(value: unknown): JsonValue {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/**
 * A tool's input as pi is to check it, and as the model is shown it. AI SDK closes every object it converts from zod
 * (`additionalProperties: false`, for strict providers), `z.record` too, and pi checks calls against exactly what it is
 * given: a 子 bot's `instance_config_write` was refused every field of its `config`. A zod schema goes through zod's
 * own conversion, as AI SDK makes it, without that step; the tool's own validation still runs before it executes.
 */
async function parametersOf(schema: AgentTool["inputSchema"]): Promise<JSONSchema7> {
  if (typeof schema === "object" && schema !== null && "_zod" in schema)
    return withCommandDescription(schema, z.toJSONSchema(schema as z.ZodType, { target: "draft-7", io: "input", reused: "inline" }) as JSONSchema7);
  return (await asSchema(schema).jsonSchema) as JSONSchema7;
}

/**
 * A command's description, optional for a direct call, is required of a script's: a model writing code leaves out every
 * field the declaration marks optional, and the console lists a task's commands by it. A call without one is refused
 * before it runs, with what is missing.
 */
function withCommandDescription(schema: object, json: JSONSchema7): JSONSchema7 {
  const shape = (schema as { shape?: Record<string, unknown> }).shape ?? {};
  const keys = Object.keys(shape).filter((key) => shape[key] === COMMAND_DESCRIPTION);
  return keys.length ? { ...json, required: [...new Set([...(json.required ?? []), ...keys])] } : json;
}
