import type { ModelMessage } from "ai";

/**
 * How a long request sheds older tool results, the same for a conversation's long turn and a background task: once the
 * actual input reaches the compaction threshold, every tool result but the latest `KEPT_TOOL_RESULTS` that is larger
 * than a few KB becomes a one-line note. Request only: the conversation or task record keeps every result.
 */

/** The latest tool results, which the next steps build on, are never shortened. */
export const KEPT_TOOL_RESULTS = 10;
/** A tool result this small stays whole. */
const SMALL_TOOL_RESULT_BYTES = 2 * 1024;

export type ToolResultPart = Extract<Extract<ModelMessage, { role: "tool" }>["content"][number], { type: "tool-result" }>;

export interface ShortenToolResultsOptions {
  /** Which tool results count and may be shortened; all by default. */
  readonly include?: (part: ToolResultPart) => boolean;
  /** Where the full result is kept, named in the note. */
  readonly record?: string;
}

/**
 * How many of the oldest tool results to show shortened, out of `count`. It only grows, so the start of each request stays
 * the same from one step to the next and the provider's prompt cache keeps working until the next shortening.
 */
export function shortenedCount(previous: number, count: number): number {
  return Math.max(previous, count - KEPT_TOOL_RESULTS);
}

/**
 * The messages with the first `count` tool results shortened to a note, when they are larger than a few KB; the same
 * array, or the same message objects, when nothing changes.
 */
export function shortenToolResults(messages: readonly ModelMessage[], count: number, options: ShortenToolResultsOptions = {}): readonly ModelMessage[] {
  if (count <= 0) return messages;
  const record = options.record ?? "记录";
  let seen = 0;
  let changed = false;
  const result = messages.map((message) => {
    if (message.role !== "tool" || seen >= count) return message;
    let partChanged = false;
    const content = message.content.map((part) => {
      if (part.type !== "tool-result" || (options.include && !options.include(part)) || seen++ >= count) return part;
      const bytes = Buffer.byteLength(JSON.stringify(part.output) ?? "");
      if (bytes <= SMALL_TOOL_RESULT_BYTES) return part;
      partChanged = true;
      return { ...part, output: { type: "text" as const, value: shortenedNote(part, bytes, record) } };
    });
    if (!partChanged) return message;
    changed = true;
    return { ...message, content };
  });
  return changed ? result : messages;
}

export function toolResultCount(messages: readonly ModelMessage[]): number {
  return messages.reduce((count, message) => count + (message.role === "tool" ? message.content.filter((part) => part.type === "tool-result").length : 0), 0);
}

function shortenedNote(part: ToolResultPart, bytes: number, record: string): string {
  // A result cut to a preview keeps its archive, which read_tool_output still pages through.
  const outputId = /"outputId":"([^"]+)"/.exec(JSON.stringify(part.output) ?? "")?.[1];
  const archived = outputId ? `完整结果仍可用 read_tool_output（id ${outputId}）读取` : "需要其中的信息就重新查看";
  return `[较早的 ${part.toolName} 结果（约 ${Math.ceil(bytes / 1024)} KB）已从这次请求中省略，${record}里还在；${archived}]`;
}
