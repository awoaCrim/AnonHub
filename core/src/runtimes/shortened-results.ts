import type { ModelMessage } from "ai";

import { isSkillInstructions } from "../skills/index.js";

/**
 * How the main bot's requests shed older tool results: every one but the latest `session.magicContext.keptToolResults` that is larger than a
 * few KB becomes a one-line note. A long turn does it to its own results once its actual input reaches the running trigger
 * (`long-turn.ts`); between turns the idle layer does it to those of finished turns (`ContextWorkspace`).
 * Request only: the conversation record keeps every result. Background tasks never shorten (no Magic Context there).
 */

/** Default `session.magicContext.keptToolResults`: the latest tool results, which the next steps build on, are never shortened. */
export const KEPT_TOOL_RESULTS = 10;
/** A tool result this small stays whole. */
const SMALL_TOOL_RESULT_BYTES = 2 * 1024;
const NOTE_START = "[较早的 ";

export type ToolResultPart = Extract<Extract<ModelMessage, { role: "tool" }>["content"][number], { type: "tool-result" }>;

export interface ShortenToolResultsOptions {
  /** Which tool results count and may be shortened; all by default. */
  readonly include?: (part: ToolResultPart) => boolean;
}

/**
 * How many of the oldest tool results to show shortened, out of `count`. It only grows, so the start of each request stays
 * the same from one step to the next and the provider's prompt cache keeps working until the next shortening.
 */
export function shortenedCount(previous: number, count: number, kept: number): number {
  return Math.max(previous, count - kept);
}

/**
 * The messages with the first `count` tool results shortened to a note, when they are larger than a few KB; the same
 * array, or the same message objects, when nothing changes.
 */
export function shortenToolResults(messages: readonly ModelMessage[], count: number, options: ShortenToolResultsOptions = {}): readonly ModelMessage[] {
  if (count <= 0) return messages;
  let seen = 0;
  let changed = false;
  const result = messages.map((message) => {
    if (message.role !== "tool" || seen >= count) return message;
    let partChanged = false;
    const content = message.content.map((part) => {
      if (part.type !== "tool-result" || (options.include && !options.include(part)) || seen++ >= count) return part;
      const bytes = Buffer.byteLength(JSON.stringify(part.output) ?? "");
      if (bytes <= SMALL_TOOL_RESULT_BYTES || isSkillRead(part)) return part;
      partChanged = true;
      return { ...part, output: { type: "text" as const, value: shortenedNote(part, bytes) } };
    });
    if (!partChanged) return message;
    changed = true;
    return { ...message, content };
  });
  return changed ? result : messages;
}

/** The instructions of a skill, which the work goes on following: its tools can only be called while they are there. */
function isSkillRead(part: ToolResultPart): boolean {
  return part.output.type === "json" && isSkillInstructions((part.output.value as { uri?: unknown } | null)?.uri);
}

/** Whether a result would become a note, or is one already. */
export function isShortenable(part: ToolResultPart): boolean {
  if (isSkillRead(part)) return false;
  return (
    Buffer.byteLength(JSON.stringify(part.output) ?? "") > SMALL_TOOL_RESULT_BYTES || (part.output.type === "text" && part.output.value.startsWith(NOTE_START))
  );
}

function shortenedNote(part: ToolResultPart, bytes: number): string {
  // A result cut to a preview keeps its archive, which read_tool_output still pages through.
  // The preview's facts line is JSON inside a text result, so its quotes may arrive escaped.
  const outputId = /\\?"outputId\\?":\\?"([a-f0-9-]{36})/.exec(JSON.stringify(part.output) ?? "")?.[1];
  const archived = outputId ? `完整结果仍可用 read_tool_output（id ${outputId}）读取` : "需要其中的信息就重新查看";
  return `${NOTE_START}${part.toolName} 结果（约 ${Math.ceil(bytes / 1024)} KB）已从这次请求中省略，对话记录里还在；${archived}]`;
}
