import type { TaskProgressDetail } from "./progress.js";
import type { TaskRecord } from "./store.js";
import type { TaskThread } from "./threads.js";

/** Of a task's updates, how many are shown, and how much of each but the latest. */
const UPDATES_SHOWN = 10;
const EARLIER_UPDATE_POINTS = 200;

/**
 * A task as the model reads it after making or changing it: which task, who does it and where it stands. The
 * instruction it just wrote is not echoed, and the store's bookkeeping (key, session, prompt prefix, compaction,
 * notification state) never reaches the model.
 */
export function taskReceipt(row: TaskRecord) {
  return {
    id: row.id,
    ...(row.agent ? { agent: row.agent } : { kind: row.kind }),
    ...(row.thread ? { session: row.thread } : {}),
    status: row.status,
    ...(row.modelRef ? { model: row.modelRef } : {}),
    ...(row.timeLimitMinutes ? { timeLimitMinutes: row.timeLimitMinutes } : {}),
    ...(row.status === "running" && row.deadlineAt ? { deadlineAt: row.deadlineAt } : {}),
    ...(row.coding ? { coding: { cli: row.coding.cli, project: row.coding.project, ...(row.coding.session ? { session: row.coding.session } : {}) } } : {}),
    ...(row.after?.length ? { after: row.after } : {}),
    ...(row.continues ? { continues: row.continues.taskId } : {}),
    ...(row.handoff?.state === "pending" ? { handoff: { id: row.handoff.id, state: row.handoff.state } } : {}),
    ...(row.pauseReason ? { pauseReason: row.pauseReason } : {}),
    ...(row.continuedBy ? { continuedBy: row.continuedBy } : {}),
  };
}

/** One task in full for task_status with an id: the receipt with what it was asked, how a running one is doing, its plan, result and latest updates. */
export function taskDetail(row: TaskRecord, progress?: TaskProgressDetail) {
  return {
    ...taskReceipt(row),
    ...(row.title ? { title: row.title } : {}),
    instruction: row.instruction,
    ...(row.followUp ? { followUp: row.followUp } : {}),
    ...(progress ? { progress } : {}),
    ...(row.plan?.length ? { plan: row.plan } : {}),
    ...(row.result ? { result: row.result } : {}),
    ...(row.handoff ? { handoff: row.handoff } : {}),
    ...(row.artifacts?.length ? { artifacts: row.artifacts } : {}),
    ...(row.interruptions ? { interruptions: row.interruptions } : {}),
    createdAt: row.createdAt,
    ...(row.startedAt ? { startedAt: row.startedAt } : {}),
    updatedAt: row.updatedAt,
    ...shownUpdates(row),
  };
}

/** A bot's session as task_status lists it: what it is about, where it was opened, whether a round is under way. */
export interface ThreadLine {
  agent: string;
  id: string;
  title: string;
  /** The group it was opened in, by title. */
  group?: string;
  state: "正在做" | "排队中" | "空闲";
  rounds: number;
  updatedAt: number;
}

export function threadLine(thread: TaskThread, rounds: readonly TaskRecord[], group?: string): ThreadLine {
  const state = rounds.some((row) => row.status === "running") ? "正在做" : rounds.some((row) => row.status === "queued") ? "排队中" : "空闲";
  return { agent: thread.agent, id: thread.id, title: thread.title, ...(group ? { group } : {}), state, rounds: rounds.length, updatedAt: thread.updatedAt };
}

/** A whole task record, told apart from the other objects the task tools return (refusals, lists, counts). */
export function isTaskRecord(value: unknown): value is TaskRecord {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string" && typeof row.key === "string" && typeof row.instruction === "string" && typeof row.status === "string";
}

/** A task's updates as read back: the newest ones, the latest in full and the earlier ones clipped. */
export function shownUpdates(row: TaskRecord): { updates?: string[]; earlierUpdates?: number } {
  const all = row.updates ?? [];
  if (!all.length) return {};
  const shown = all.slice(-UPDATES_SHOWN);
  return {
    updates: shown.map((text, index) => (index === shown.length - 1 ? text : clip(text, EARLIER_UPDATE_POINTS))),
    ...(all.length > shown.length ? { earlierUpdates: all.length - shown.length } : {}),
  };
}

function clip(text: string, kept: number): string {
  const points = Array.from(text);
  return points.length > kept ? `${points.slice(0, kept).join("")}…` : text;
}
