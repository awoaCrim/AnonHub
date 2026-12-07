import type { LanguageModelV3Content, LanguageModelV3FinishReason, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { logger } from "@yesimbot/foundation";
import type { LanguageModelMiddleware } from "ai";

/**
 * DeepSeek writes tool calls in its own DSML markup; a gateway that does not parse it passes the markup on as plain text,
 * and the call is lost (the turn ends as if the model had only spoken):
 *
 *   <｜DSML｜function_calls>                     (also seen as `<｜｜DSML｜｜ calls>`)
 *   <｜DSML｜invoke name="task_report">
 *   <｜DSML｜parameter name="result" string="true">text</｜DSML｜parameter>
 *   <｜DSML｜parameter name="notify" string="false">true</｜DSML｜parameter>
 *   </｜DSML｜invoke>
 *   </｜DSML｜function_calls>
 *
 * A complete block naming only tools of the request becomes those tool calls, as the model meant; anything else stays text.
 */
const TAG = String.raw`｜{1,2}DSML｜{1,2}\s*`;
const BLOCK = new RegExp(String.raw`<${TAG}(?:function_)?calls>([\s\S]*?)</${TAG}(?:function_)?calls>`);
const INVOKE = new RegExp(String.raw`<${TAG}invoke\s+name="([^"]+)"\s*>([\s\S]*?)</${TAG}invoke>`, "g");
const PARAMETER = new RegExp(String.raw`<${TAG}parameter\s+name="([^"]+)"(?:\s+string="(true|false)")?\s*>([\s\S]*?)</${TAG}parameter>`, "g");
/** Where a block may begin; text from here on is held back while streaming until it is known to be one or not. */
const OPENING = "<｜";

const log = logger("yesimbot.provider");

interface RecoveredCalls {
  /** What the model wrote before the block. */
  readonly before: string;
  readonly calls: { readonly toolName: string; readonly input: string }[];
}

/** Restores tool calls a gateway left in the text as DeepSeek DSML markup. */
export function leakedToolCallsMiddleware(provider: string, model: string): LanguageModelMiddleware {
  const recovered = (calls: RecoveredCalls["calls"]) =>
    log.warn("provider.leaked_tool_calls_recovered", { provider, model, tools: calls.map((call) => call.toolName) });
  return {
    specificationVersion: "v3",
    wrapGenerate: async ({ doGenerate, params }) => {
      const result = await doGenerate();
      const names = toolNames(params.tools);
      if (!names.size || result.content.some((part) => part.type === "tool-call")) return result;
      const content: LanguageModelV3Content[] = [];
      let found = false;
      for (const part of result.content) {
        const parsed = part.type === "text" ? parseLeakedCalls(part.text, names) : undefined;
        if (!parsed) {
          content.push(part);
          continue;
        }
        found = true;
        recovered(parsed.calls);
        if (parsed.before.trim()) content.push({ type: "text", text: parsed.before.trimEnd() });
        for (const call of parsed.calls) content.push({ type: "tool-call", toolCallId: callId(), ...call });
      }
      return found ? { ...result, content, finishReason: toolCallsFinish(result.finishReason) } : result;
    },
    wrapStream: async ({ doStream, params }) => {
      const result = await doStream();
      const names = toolNames(params.tools);
      if (!names.size) return result;
      // Text of the current text part from a possible block on, and the ids of text parts whose end is held with it.
      let held = "";
      let holding = false;
      let textId: string | undefined;
      let realCalls = false;
      const heldEnds: string[] = [];
      const flush = (controller: TransformStreamDefaultController<LanguageModelV3StreamPart>) => {
        if (held && textId !== undefined) controller.enqueue({ type: "text-delta", id: textId, delta: held });
        for (const id of heldEnds) controller.enqueue({ type: "text-end", id });
        held = "";
        holding = false;
        heldEnds.length = 0;
      };
      const stream = result.stream.pipeThrough(
        new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform(part, controller) {
            if (part.type === "tool-call") realCalls = true;
            if (part.type === "text-delta") {
              textId = part.id;
              if (holding) {
                held += part.delta;
                return;
              }
              const text = held + part.delta;
              const start = text.indexOf(OPENING);
              // A trailing "<" may be the start of a block split across deltas.
              const cut = start >= 0 ? start : text.endsWith("<") ? text.length - 1 : text.length;
              if (cut > 0) controller.enqueue({ ...part, delta: text.slice(0, cut) });
              held = text.slice(cut);
              holding = start >= 0;
              return;
            }
            if (part.type === "text-end" && held) {
              heldEnds.push(part.id);
              // Only a trailing "<" was held: the part ends here, as written.
              if (!holding) flush(controller);
              return;
            }
            if (part.type === "finish") {
              const parsed = holding && !realCalls ? parseLeakedCalls(held, names) : undefined;
              if (!parsed) {
                flush(controller);
                controller.enqueue(part);
                return;
              }
              recovered(parsed.calls);
              if (parsed.before && textId !== undefined) controller.enqueue({ type: "text-delta", id: textId, delta: parsed.before });
              for (const id of heldEnds) controller.enqueue({ type: "text-end", id });
              for (const call of parsed.calls) controller.enqueue({ type: "tool-call", toolCallId: callId(), ...call });
              held = "";
              holding = false;
              heldEnds.length = 0;
              controller.enqueue({ ...part, finishReason: toolCallsFinish(part.finishReason) });
              return;
            }
            if (holding && part.type !== "text-start") flush(controller);
            controller.enqueue(part);
          },
          flush(controller) {
            flush(controller);
          },
        }),
      );
      return { ...result, stream };
    },
  };
}

/** The tool calls of a complete DSML block in `text`, when every one names a tool of the request. */
export function parseLeakedCalls(text: string, names: ReadonlySet<string>): RecoveredCalls | undefined {
  const block = BLOCK.exec(text);
  if (!block || text.slice(block.index + block[0].length).trim()) return undefined;
  const calls: RecoveredCalls["calls"][number][] = [];
  for (const [, toolName = "", body = ""] of block[1]!.matchAll(INVOKE)) {
    if (!names.has(toolName)) return undefined;
    const input: Record<string, unknown> = {};
    for (const [, name = "", string, value = ""] of body.matchAll(PARAMETER)) input[name] = string === "true" ? value : parsed(value);
    calls.push({ toolName, input: JSON.stringify(input) });
  }
  return calls.length ? { before: text.slice(0, block.index), calls } : undefined;
}

/** A parameter marked as not a string is JSON; one that does not parse is kept as written. */
function parsed(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function toolNames(tools: readonly { type: string; name: string }[] | undefined): Set<string> {
  return new Set((tools ?? []).filter((tool) => tool.type === "function").map((tool) => tool.name));
}

function toolCallsFinish(reason: LanguageModelV3FinishReason): LanguageModelV3FinishReason {
  return { ...reason, unified: "tool-calls" };
}

function callId(): string {
  return `dsml-${crypto.randomUUID()}`;
}
