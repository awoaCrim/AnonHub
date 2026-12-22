import { homedir } from "node:os";
import { join } from "node:path";

import { walk } from "../files.js";
import type { Json, SessionMessage } from "../protocol.js";
import { object, objects, oneLine, string } from "../values.js";

const SESSIONS = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");

/** The rollouts of every session, by year, month and day. */
export function rollouts(): Promise<string[]> {
  return walk(SESSIONS, (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"), 4);
}

export async function rolloutOf(id: string): Promise<string | undefined> {
  return (await rollouts()).find((file) => file.endsWith(`${id}.jsonl`));
}

export function metaOf(rows: readonly Json[]): { id?: string; project?: string } {
  const payload = object(rows.find((row) => row.type === "session_meta")?.payload);
  return { id: string(payload.id) ?? string(payload.session_id), project: string(payload.cwd) };
}

/** Whether the latest turn has begun and not ended. */
export function turnOpen(rows: readonly Json[]): boolean {
  const last = rows.map(eventType).findLast((type) => type === "task_started" || type === "task_complete" || type === "turn_aborted");
  return last === "task_started";
}

export function quotaOf(rows: readonly Json[]): string | null {
  for (const row of rows.toReversed()) {
    if (eventType(row) !== "token_count") continue;
    const limits = object(object(row.payload).rate_limits);
    const windows = [limits.primary, limits.secondary].filter(Boolean).map(object);
    if (windows.length)
      return windows.map((item) => `${Math.round(Number(item.window_minutes ?? 0) / 60)} 小时窗口已用 ${String(item.used_percent)}%`).join("；");
  }
  return null;
}

/** One entry per message and per call, the oldest first. */
export function messagesOf(rows: readonly Json[]): SessionMessage[] {
  return rows.flatMap((row): SessionMessage[] => {
    const item = itemOf(row);
    const at = string(row.timestamp);
    switch (item?.type) {
      case "UserMessage":
        return [{ role: "user", at, text: textOf(item) }];
      case "AgentMessage":
        return [{ role: "assistant", at, text: textOf(item) }];
      case "CommandExecution":
        return [{ role: "tool", at, text: `bash ${oneLine(commandOf(item))}` }];
      case "FileChange":
        return [{ role: "tool", at, text: `edit_file ${Object.keys(object(item.changes)).join("、")}` }];
      default:
        return [];
    }
  });
}

/** A rollout's row as the event `codex exec --json` prints for the same thing. */
export function eventOf(row: Json): Json | undefined {
  switch (eventType(row)) {
    case "task_started":
      return { type: "turn.started" };
    case "task_complete":
      return { type: "turn.completed" };
    case "turn_aborted":
      return { type: "turn.aborted" };
  }
  const item = itemOf(row);
  const completed = (fields: Json) => ({ type: "item.completed", item: { id: item?.id, ...fields } });
  switch (item?.type) {
    case "AgentMessage":
      return completed({ type: "agent_message", text: textOf(item) });
    case "CommandExecution":
      return completed({
        type: "command_execution",
        command: commandOf(item),
        aggregated_output: item.aggregated_output,
        exit_code: item.exit_code,
        status: item.status,
      });
    case "FileChange":
      return completed({
        type: "file_change",
        changes: Object.entries(object(item.changes)).map(([path, change]) => ({ path, kind: object(change).type })),
        status: "completed",
      });
    default:
      return undefined;
  }
}

function eventType(row: Json): string | undefined {
  return row.type === "event_msg" ? string(object(row.payload).type) : undefined;
}

function itemOf(row: Json): Json | undefined {
  return eventType(row) === "item_completed" ? object(object(row.payload).item) : undefined;
}

function textOf(item: Json): string {
  return objects(item.content)
    .map((part) => string(part.text) ?? "")
    .join("\n");
}

/** The command itself: Codex keeps the shell that runs it before it. */
function commandOf(item: Json): string {
  return String((Array.isArray(item.command) ? item.command.at(-1) : item.command) ?? "");
}
