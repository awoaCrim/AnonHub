import type { Json, Outcome, Question, SessionMessage } from "../protocol.js";
import { clip, object, objects, oneLine, string } from "../values.js";

/** The parts of a row's message; a message that is plain text is one text part. */
export function parts(row: Json): Json[] {
  const { content } = object(row.message);
  return typeof content === "string" ? [{ type: "text", text: content }] : objects(content);
}

export function textOf(row: Json): string {
  return parts(row)
    .filter((part) => part.type === "text")
    .map((part) => string(part.text) ?? "")
    .join("\n")
    .trim();
}

/** The name the user gave the session, else the one Claude Code did, else its first words. */
export function titleOf(rows: readonly Json[]): string {
  const last = (type: string, field: string) => string(rows.findLast((row) => row.type === type && string(row[field]))?.[field]);
  const named = last("custom-title", "customTitle") ?? last("agent-name", "agentName") ?? last("ai-title", "aiTitle");
  const said = named ?? rows.map((row) => (row.type === "user" ? spoken(row) : "")).find(Boolean) ?? "";
  return clip(oneLine(said), 80);
}

/** When the prompt cache runs out: the newest answer with usage, plus the cache's lifetime (an hour only when asked for). */
export function cacheExpiry(rows: readonly Json[]): number | null {
  const row = rows.findLast((item) => item.type === "assistant" && object(item.message).usage);
  if (!row) return null;
  const usage = object(object(row.message).usage);
  if (!usage.cache_creation_input_tokens && !usage.cache_read_input_tokens) return null;
  const hour = Number(object(usage.cache_creation).ephemeral_1h_input_tokens) > 0 || row.promptCacheRequested === "1h";
  const at = Date.parse(String(row.timestamp));
  return Number.isFinite(at) ? at + (hour ? 3_600_000 : 300_000) : null;
}

/** The questions of AskUserQuestion calls that have no result yet. */
export function openQuestions(rows: readonly Json[]): Question[] {
  const open = new Map<unknown, Json>();
  for (const row of rows)
    for (const part of parts(row)) {
      if (row.type === "assistant" && part.type === "tool_use" && part.name === "AskUserQuestion") open.set(part.id, object(part.input));
      if (row.type === "user" && part.type === "tool_result") open.delete(part.tool_use_id);
    }
  return [...open.values()].flatMap(questionsOf);
}

export function questionsOf(input: Json): Question[] {
  return objects(input.questions).map((item) => ({
    question: string(item.question) ?? "",
    options: objects(item.options).map((option) => ({ label: string(option.label) ?? "" })),
  }));
}

/** One entry per message and per call, the oldest first. */
export function messagesOf(rows: readonly Json[]): SessionMessage[] {
  return rows.flatMap((row): SessionMessage[] => {
    const at = string(row.timestamp);
    if (row.type === "user") {
      const text = spoken(row);
      return text ? [{ role: "user", at, text }] : [];
    }
    if (row.type !== "assistant") return [];
    return parts(row).flatMap((part): SessionMessage[] => {
      const text = part.type === "text" && string(part.text)?.trim();
      if (text) return [{ role: "assistant", at, text }];
      return part.type === "tool_use" ? [{ role: "tool", at, text: `${String(part.name)} ${oneLine(JSON.stringify(part.input ?? {}))}` }] : [];
    });
  });
}

/** How a turn that went quiet ended, by the last thing said in it. */
export function endedBy(last: Json | undefined, alive: boolean): Outcome {
  if (!last) return { reason: "stopped", detail: "会话没有任何动静，这一轮可能没有开始。" };
  if (last.type === "assistant" && last.isApiErrorMessage) return { reason: "failed", detail: textOf(last) };
  if (last.type === "user" && textOf(last).includes("[Request interrupted")) return { reason: "stopped", detail: "会话的这一轮被打断了。" };
  if (last.type === "assistant" && !parts(last).some((part) => part.type === "tool_use")) return { reason: "completed" };
  return { reason: "stopped", detail: alive ? "这一轮没有做完就停了。" : "会话的进程已经不在，这一轮没有做完。" };
}

/** What a user row says; Claude Code's own notes (`<command-name>` and the like) are nobody's words. */
function spoken(row: Json): string {
  const text = textOf(row);
  return text.startsWith("<") ? "" : text;
}
