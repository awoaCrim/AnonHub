import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import type { ModelFailureInfo } from "@yesimbot/agent-runtime";
import { newId, readJson, systemClock, writeFileAtomic, type Clock } from "@yesimbot/foundation";

import type { HeartbeatNotice } from "../heartbeat/index.js";
import type { CodingTarget } from "./coding.js";
import { TASK_ERRORS, taskError } from "./errors.js";
import { MAX_TASK_AFTER, MIN_TASK_MINUTES } from "./limits.js";
import { taskPlanSchema, type TaskPlan } from "./plan.js";
import { isTaskSource, type TaskSource } from "./source.js";

/** Work handed to a bot, or a silent schedule's run. */
export type TaskKind = "task" | "schedule";

export type TaskStatus = "queued" | "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "unknown";

export interface TaskHandoff {
  id: string;
  state: "pending" | "resolved" | "cancelled";
  instruction: string;
  deviceId?: string;
  requestedAt: number;
  resolvedAt?: number;
}

export interface TaskRecord {
  id: string;
  key: string;
  channel: string;
  session: string;
  kind: TaskKind;
  /** The 职能 it was delegated to (`TaskAgent.name`); absent on schedule runs and on records from before 职能. */
  agent?: string;
  /**
   * The console's group its latest work came from: what is said to the bot there goes on in this task, and the result
   * is read there and wakes no conversation.
   */
  group?: string;
  /** When the newest message of the group was said that its bot has read here. */
  heard?: number;
  /** When a run in a group first used a tool: until then it only talks there, which is no work to follow. */
  workedAt?: number;
  /** When a run in a group last said something there before its report (`group_say`). */
  saidAt?: number;
  /** What its latest work was asked for, in one line; absent while that is the first line of `instruction`. */
  title?: string;
  /** In a group, the newest word it was given, in one line: the title once it does something for it. */
  asked?: string;
  /** Who its latest word in a group came privately from: what it says there goes to that one alone. */
  privateTo?: string;
  /** A heartbeat's run: what it wants told passes the host's gate (`TaskHost.notices`). */
  heartbeat?: true;
  /** What a heartbeat's run has to tell, once the gate let it through. */
  notice?: HeartbeatNotice;
  /** The first delegation, unchanged by what follows. */
  instruction: string;
  /** What it was told after the delegation, oldest first: supplements, later work, a handoff's resolution. */
  updates?: string[];
  /** Where in `updates` the latest run's work starts; unset while the first delegation is the work. */
  roundFrom?: number;
  /** How full its session was at the end of its latest run: the last request's input against the model's window. */
  contextFill?: number;
  /** When its latest run ended: an idle session is compacted before it carries on. */
  ranAt?: number;
  /** The session's system prompt, the same from run to run until its next compaction. */
  prefix?: string;
  /**
   * The next run's input when the task resumes on its own transcript, which already holds the delegation and everything
   * done since; cleared once that run ends.
   */
  followUp?: string;
  /** Pinned canonical model reference. Absent on records created before model selection existed. */
  modelRef?: string;
  /** The model a run under way goes on with once `modelRef` fails it (`Tasks.switchModel`); its next run starts with it. */
  nextModel?: string;
  /** The models that failed it before it went on with another: what each model last did is told from these as well. */
  leftModels?: { model: string; at: number; failure: Pick<ModelFailureInfo, "kind" | "status" | "said"> }[];
  /** How its model failed its latest run, as the service put it; cleared by a run that finishes. */
  modelFailure?: Pick<ModelFailureInfo, "kind" | "status" | "said">;
  /**
   * Minutes after which the main conversation hears that a run is still going, chosen by it at delegation; absent on
   * older records. The task is never stopped for it.
   */
  timeLimitMinutes?: number;
  /** When the running run is next reported as overtime; set when a run starts, moved by each notice and extension. */
  deadlineAt?: number;
  /** Captured by task_create; never accepted as a tool argument. */
  source?: TaskSource;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  progress?: string;
  handoff?: TaskHandoff;
  result?: string;
  /** Host-confirmed internal pause; this does not request human control of a device. */
  pauseReason?: "context_budget";
  artifacts?: string[];
  /** `skipped`: a schedule task found nothing worth telling, so the main conversation never heard of it. */
  notification?: "pending" | "claimed" | "delivered" | "unknown" | "obsolete" | "skipped";
  /** When its latest run started. */
  startedAt?: number;
  /** Carries on unfinished work: created in the turn that received that task's result (`depth` counts the chain). */
  continues?: { taskId: string; depth: number };
  /** A budget-paused task whose remaining work a later task took over; it no longer waits for anything. */
  continuedBy?: string;
  /** Tasks of the same conversation this one starts after (once each has stopped running); it gets their reports. */
  after?: string[];
  /**
   * When the owner archived this finished task: the console no longer lists it, task_status still does.
   */
  archivedAt?: number;
  /**
   * How many times in a row a process loss cut it off while it ran, without a step in between; past `MAX_AUTO_RESUMES`
   * it is no longer carried on by itself.
   */
  interruptions?: number;
  /** The worker's plan (`task_plan`), kept across compactions and restarts. */
  plan?: TaskPlan;
  /** A task that sends into or watches a Claude Code / Codex session on a computer; no worker of Core's runs for it. */
  coding?: CodingTarget;
  /** The script's background job on the computer, while it runs: a task cut off by a restart follows it again. */
  codingJob?: string;
  /** The pi conversation its worker runs in; a resumed task carries it on. */
  conversation?: string;
  /** The bot's session this round belongs to (`ThreadStore`). */
  thread?: string;
}

/**
 * A task a process loss cut off carries on by itself after the restart (a deploy restarts the host), at most this many
 * times in a row without getting a step further: a task that keeps bringing the process down is handed to the main
 * conversation instead.
 */
export const MAX_AUTO_RESUMES = 3;

/** One instance-owned journal. Serialize every mutation; publish only after the atomic write. */
export class TaskStore {
  /** Tasks this load found cut off by a process loss (running or queued before), for their result to say how far they got. */
  readonly interrupted: string[] = [];
  /** Tasks this load found cut off that carry on by themselves, queued again; `running` when one may have acted already. */
  readonly resumable: { id: string; running: boolean }[] = [];
  private records = new Map<string, TaskRecord>();
  private tail: Promise<unknown> = Promise.resolve();
  private loaded?: Promise<void>;
  private closed = false;
  constructor(
    private readonly directory: string,
    private readonly clock: Clock = systemClock(),
  ) {}
  load(): Promise<void> {
    return (this.loaded ??= (async () => {
      const rows = await readJson(join(this.directory, "tasks.json"), { parse: (value) => value as TaskRecord[] });
      if (!rows) return;
      if (
        !Array.isArray(rows) ||
        rows.some((row) => !row || !/^[a-f0-9-]{36}$/.test(row.id) || typeof row.channel !== "string" || typeof row.instruction !== "string")
      )
        throw taskError(TASK_ERRORS.task_store_invalid, { detail: "rows" });
      for (const row of rows) {
        if (row.modelRef !== undefined && (typeof row.modelRef !== "string" || !row.modelRef || row.modelRef.length > 512))
          throw taskError(TASK_ERRORS.task_store_invalid, { detail: "modelRef" });
        if (row.agent !== undefined && typeof row.agent !== "string") throw taskError(TASK_ERRORS.task_store_invalid, { detail: "agent" });
        if (row.followUp !== undefined && typeof row.followUp !== "string") throw taskError(TASK_ERRORS.task_store_invalid, { detail: "followUp" });
        if (row.source !== undefined && !isTaskSource(row.source)) throw taskError(TASK_ERRORS.task_store_invalid, { detail: "source" });
        if (
          row.continues !== undefined &&
          (!row.continues ||
            !/^[a-f0-9-]{36}$/.test(row.continues.taskId) ||
            !Number.isSafeInteger(row.continues.depth) ||
            row.continues.depth < 1 ||
            row.continues.depth > 100)
        )
          throw taskError(TASK_ERRORS.task_store_invalid, { detail: "continuation" });
        if (row.continuedBy !== undefined && (typeof row.continuedBy !== "string" || !/^[a-f0-9-]{36}$/.test(row.continuedBy)))
          throw taskError(TASK_ERRORS.task_store_invalid, { detail: "continuation" });
        if (
          row.after !== undefined &&
          (!Array.isArray(row.after) ||
            !row.after.length ||
            row.after.length > MAX_TASK_AFTER ||
            row.after.some((id) => typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)))
        )
          throw taskError(TASK_ERRORS.task_store_invalid, { detail: "after" });
        if (row.group !== undefined && typeof row.group !== "string") throw taskError(TASK_ERRORS.task_store_invalid, { detail: "group" });
        if (row.title !== undefined && typeof row.title !== "string") throw taskError(TASK_ERRORS.task_store_invalid, { detail: "title" });
        if (row.asked !== undefined && typeof row.asked !== "string") throw taskError(TASK_ERRORS.task_store_invalid, { detail: "asked" });
        if (row.heard !== undefined && typeof row.heard !== "number") throw taskError(TASK_ERRORS.task_store_invalid, { detail: "heard" });
        if (row.pauseReason !== undefined && row.pauseReason !== "context_budget") throw taskError(TASK_ERRORS.task_store_invalid, { detail: "pauseReason" });
        if (row.archivedAt !== undefined && !Number.isSafeInteger(row.archivedAt)) throw taskError(TASK_ERRORS.task_store_invalid, { detail: "archivedAt" });
        if (row.ranAt !== undefined && !Number.isSafeInteger(row.ranAt)) throw taskError(TASK_ERRORS.task_store_invalid, { detail: "ranAt" });
        if (row.interruptions !== undefined && !Number.isSafeInteger(row.interruptions))
          throw taskError(TASK_ERRORS.task_store_invalid, { detail: "interruptions" });
        if (row.prefix !== undefined && typeof row.prefix !== "string") throw taskError(TASK_ERRORS.task_store_invalid, { detail: "prefix" });
        if (row.plan !== undefined && !taskPlanSchema.safeParse(row.plan).success) throw taskError(TASK_ERRORS.task_store_invalid, { detail: "plan" });
        if (row.thread !== undefined && typeof row.thread !== "string") throw taskError(TASK_ERRORS.task_store_invalid, { detail: "thread" });
        // No upper bound: a stored limit stays valid when the setting is lowered later.
        if (
          !withinBudget(row.timeLimitMinutes, { min: MIN_TASK_MINUTES, max: Number.MAX_SAFE_INTEGER }) ||
          (row.deadlineAt !== undefined && !Number.isSafeInteger(row.deadlineAt))
        )
          throw taskError(TASK_ERRORS.task_store_invalid, { detail: "timeLimitMinutes" });
        const h = row.handoff;
        if (
          h &&
          (!/^[a-f0-9-]{36}$/.test(h.id) ||
            !["pending", "resolved", "cancelled"].includes(h.state) ||
            typeof h.instruction !== "string" ||
            !h.instruction.trim() ||
            h.instruction.length > 2000 ||
            !Number.isFinite(h.requestedAt) ||
            (h.deviceId !== undefined && !/^[a-f0-9-]{36}$/.test(h.deviceId)))
        )
          throw taskError(TASK_ERRORS.task_store_invalid, { detail: "handoff" });
      }
      this.records = new Map(rows.map((row) => [row.id, row]));
      for (const record of this.records.values()) {
        // Tasks were once split by kind of operation (computer, content, service); all of them are work handed to a bot.
        if (record.kind !== "schedule") record.kind = "task";
        // A task cut off by a process loss carries on on its own transcript once the host is ready (`Tasks.resumeInterrupted`).
        // Nothing is replayed: a call still running at the loss is not run again, the worker is told its effect is
        // unknown and checks it first. One that ran is queued again; one cut off too often goes to the main conversation.
        if (["running", "queued"].includes(record.status)) {
          const running = record.status === "running";
          if (running) record.interruptions = (record.interruptions ?? 0) + 1;
          if ((record.interruptions ?? 0) <= MAX_AUTO_RESUMES) {
            this.resumable.push({ id: record.id, running });
            record.status = "queued";
          } else {
            // Cut off too often: the main conversation is told instead and checks what happened itself; the task had not
            // handed anything over yet, so this is its only result.
            this.interrupted.push(record.id);
            record.status = "unknown";
            record.result = "进程中断，执行结果需要核实；未自动重新执行。";
            // A silent schedule's run tells the main conversation only what it chose to; its schedule records the interruption.
            record.notification ??= record.kind === "schedule" ? "skipped" : "pending";
          }
        }
        if (record.notification === "claimed") record.notification = "unknown";
      }
      await this.persist(this.records);
    })());
  }
  async list(channel?: string): Promise<TaskRecord[]> {
    await this.load();
    await this.tail;
    return [...this.records.values()]
      .filter((row) => !channel || row.channel === channel)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((row) => structuredClone(row));
  }
  async get(id: string): Promise<TaskRecord | undefined> {
    await this.load();
    await this.tail;
    const row = this.records.get(id);
    return row && structuredClone(row);
  }
  async findByKey(channel: string, key: string): Promise<TaskRecord | undefined> {
    await this.load();
    await this.tail;
    const row = [...this.records.values()].find((record) => record.channel === channel && record.key === key);
    return row && structuredClone(row);
  }
  async create(
    input: Pick<TaskRecord, "key" | "channel" | "session" | "kind" | "instruction"> &
      Pick<Partial<TaskRecord>, "agent" | "group" | "heard" | "source" | "modelRef" | "continues" | "timeLimitMinutes" | "after" | "coding">,
  ): Promise<{ record: TaskRecord; created: boolean }> {
    await this.load();
    return this.mutate((rows) => {
      const existing = [...rows.values()].find((row) => row.channel === input.channel && row.key === input.key);
      if (existing) return { record: structuredClone(existing), created: false };
      if ([...rows.values()].filter((row) => !terminalTask(row.status)).length >= 64) throw taskError(TASK_ERRORS.task_queue_full);
      const record: TaskRecord = { ...input, id: newId(), status: "queued", createdAt: this.clock.now(), updatedAt: this.clock.now() };
      rows.set(record.id, record);
      return { record: structuredClone(record), created: true };
    });
  }
  async update(id: string, change: (record: TaskRecord) => void): Promise<TaskRecord> {
    await this.load();
    return this.mutate((rows) => {
      const row = rows.get(id);
      if (!row) throw taskError(TASK_ERRORS.task_not_found);
      change(row);
      // A task that starts again is no longer archived: the console shows it while it runs.
      if (!finishedTask(row)) delete row.archivedAt;
      row.updatedAt = this.clock.now();
      return structuredClone(row);
    });
  }
  /**
   * Archives these finished tasks, or brings them back, in one write; a task still open, already in that state or
   * unknown is left as it is. Returns the IDs it changed.
   */
  async archive(ids: readonly string[], archived: boolean): Promise<string[]> {
    await this.load();
    return this.mutate((rows) => {
      const changed: string[] = [];
      for (const id of new Set(ids)) {
        const row = rows.get(id);
        if (!row || !finishedTask(row) || !!row.archivedAt === archived) continue;
        if (archived) row.archivedAt = this.clock.now();
        else delete row.archivedAt;
        changed.push(id);
      }
      return changed;
    });
  }
  /** Moves every task of a conversation's session file to the file that continues it, in one write. */
  async moveSession(channel: string, from: string, to: string): Promise<void> {
    await this.load();
    if (![...this.records.values()].some((row) => row.channel === channel && row.session === from)) return;
    await this.mutate((rows) => {
      for (const row of rows.values()) if (row.channel === channel && row.session === from) row.session = to;
    });
  }
  /** Waits for every write already queued; any later mutation is refused, so nothing touches the directory afterwards. */
  async close(): Promise<void> {
    this.closed = true;
    await this.tail;
  }
  private mutate<T>(change: (rows: Map<string, TaskRecord>) => T): Promise<T> {
    if (this.closed) return Promise.reject(taskError(TASK_ERRORS.task_service_stopping));
    const operation = this.tail.then(async () => {
      const draft = new Map([...this.records].map(([id, row]) => [id, structuredClone(row)]));
      const result = change(draft);
      await this.persist(draft);
      this.records = draft;
      return result;
    });
    this.tail = operation.catch(() => {});
    return operation;
  }
  private async persist(rows: Map<string, TaskRecord>): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await writeFileAtomic(join(this.directory, "tasks.json"), JSON.stringify([...rows.values()]) + "\n");
  }
}

export const terminalTask = (status: TaskStatus) => ["succeeded", "failed", "cancelled", "unknown"].includes(status);

/** Nothing more will happen: it ended, or a later task carries on its work. */
export const finishedTask = (row: Pick<TaskRecord, "status" | "continuedBy">) => terminalTask(row.status) || row.continuedBy !== undefined;

/** An optional whole number within the bounds. */
export function withinBudget(value: unknown, bounds: { readonly min: number; readonly max: number }): boolean {
  return value === undefined || (Number.isSafeInteger(value) && (value as number) >= bounds.min && (value as number) <= bounds.max);
}

/** What the latest run was asked to do, in full: the first delegation with what was added to it, or the later work since; each its own paragraph. */
export function taskDelegation(row: Pick<TaskRecord, "instruction" | "updates" | "roundFrom">): string {
  const updates = row.updates ?? [];
  return (row.roundFrom === undefined ? [row.instruction, ...updates] : updates.slice(row.roundFrom)).join("\n\n");
}
