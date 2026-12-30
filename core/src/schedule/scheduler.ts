import { channelStorageDirectory } from "@yesimbot/contracts";
import { errorFields, logger, type Clock, type Logger } from "@yesimbot/foundation";

import { contextFromRecord, type ChannelContext } from "../channels/index.js";
import type { Heartbeats } from "../heartbeat/index.js";
import { backgroundHeartbeat, conversationHeartbeat } from "../heartbeat/prompt.js";
import { CHANNEL_TYPE, type EventRecord } from "../messages/index.js";
import type { ScheduledRun, ScheduledRunResult } from "../tasks/manager.js";
import { reject } from "./errors.js";
import type { ScheduleRunReason } from "./run-history.js";
import { directUserId, ScheduleStore } from "./store.js";
import type { Schedule, ScheduleLastResult, ScheduleWatch } from "./types.js";
import { uncheckedWatch, watchChange, watched, watchReading, type WatchShellResult } from "./watch.js";

/** Upper bound on concurrent Core trigger calls the scheduler admits. */
export const MAX_CONCURRENT_TRIGGERS = 5;

/** Node's largest reliable timeout delay; longer waits are re-evaluated in chunks. */
const MAX_TIMER_DELAY = 0x7fffffff;

/** After the store failed, what is due is tried again this much later: at once would spin while the store stays broken. */
const STORE_FAILED_WAIT = 60_000;

/** Starts a one-shot timer and returns its cancel; the host's timers go away with the plugin. */
export type ScheduleTimer = (callback: () => void, milliseconds: number) => () => void;

type Outcome = Exclude<ScheduleLastResult["status"], "submitting">;

/** What Core's `Messenger.postAndReport` resolves with; older cores only offer `post`. */
type PostReport = { kind: string; outcome?: { status: "done" | "failed" | "aborted"; delivered: boolean; sendAttempted?: boolean } } | undefined;

type DueOptions = {
  trigger: true;
  ifBusy: "defer" | "reject";
  delivery: "channel";
  historyMode?: "conversation";
  onTurnStart?: (turn: { turnId: string; startedAt: string }) => Promise<void>;
};

/** Runs a watch's command where the task's own commands run: on the computer of the bot that does it, or in the sandbox. */
export type WatchShell = (
  schedule: Pick<Schedule, "platform" | "type" | "channelId" | "selfId" | "userId" | "agent">,
  command: string,
) => Promise<WatchShellResult>;

/** What the scheduler needs from its host besides the Store. */
export interface ScheduleSchedulerDeps {
  readonly messenger: DuePoster;
  /** Core's background tasks: a silent schedule runs there, on the task model. */
  readonly tasks: BackgroundRunner;
  readonly shell: WatchShell;
  readonly timer: ScheduleTimer;
  readonly clock: Clock;
  /** When heartbeats run and speak. */
  readonly heartbeats: Heartbeats;
  /** Whether a conversation is one of the owner's own. */
  readonly isOwner: (context: ChannelContext) => boolean;
  readonly logger?: Logger;
}

export interface DuePoster {
  post(event: EventRecord, options: DueOptions): Promise<unknown>;
  postAndReport?(event: EventRecord, options: DueOptions): Promise<PostReport>;
}

export interface BackgroundRunner {
  runScheduled(event: EventRecord, request: ScheduledRun): Promise<ScheduledRunResult>;
  /** One of the instance's bots by name, which a schedule can be given to. */
  bot?(name: string): Promise<unknown>;
}

interface LiveTrigger {
  admitted: boolean;
}

/** What a watch's check found: what the task is told, and the watch as it stands once that was dealt with. */
interface Finding {
  readonly change: string;
  readonly seen: ScheduleWatch;
}

/**
 * Earliest-due timer scheduler over the durable ScheduleStore. It arms one
 * timer for the earliest enabled `nextRunAt`, and on wake claims every
 * currently due occurrence through the Store before submitting a complete
 * `schedule.due` EventRecord to Core. Post calls are bounded
 * to `MAX_CONCURRENT_TRIGGERS`; a due occurrence without a free slot is
 * recorded as missed instead of entering a backlog. Each occurrence's result
 * is how its turn ended. Time comes from the Clock and the
 * timer from the host.
 */
export class ScheduleScheduler {
  private readonly live = new Map<string, LiveTrigger>();
  /** The watches whose command is running: a check that takes longer than its interval is not started twice. */
  private readonly checking = new Set<string>();
  private readonly logger: Logger;
  private cancelTimer: (() => void) | null = null;
  private running = false;

  public constructor(
    private readonly store: ScheduleStore,
    private readonly deps: ScheduleSchedulerDeps,
  ) {
    this.logger = deps.logger ?? logger("yesimbot.schedule");
  }

  /** Recovers persisted schedules, then arms the earliest due timer. */
  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const repairs = await this.store.recover(new Date(this.deps.clock.now()));
    for (const repair of repairs) {
      const detail = { id: repair.id, title: repair.title, occurrenceAt: repair.occurrenceAt };
      if (repair.status === "replay") this.logger.info("schedule.replay_late", detail);
      else this.logger.warn(`schedule.${repair.status}`, detail);
    }
    // The quiet hours may have been changed in the settings since they moved a heartbeat.
    await this.store.reviseHeartbeats();
    await this.arm();
  }

  /**
   * Prevents new due submissions and clears the pending timer. Persisted rows
   * stay intact, and already admitted trigger calls remain owned by the
   * existing Core trigger drain and runtime stop behavior.
   */
  public stop(): void {
    this.running = false;
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  /**
   * The account holder has a plan done now, as if it had come due: a watch checks first, and a heartbeat may speak only
   * where it might anyway. Its own times stay as they are. True once its run started, false when its check found nothing
   * new; the run itself goes on after that. `skipCheck`: the task is done without a look at what its watch prints, which
   * stays as last seen.
   */
  public async runNow(id: string, { skipCheck = false }: { skipCheck?: boolean } = {}): Promise<boolean> {
    const { schedule: row } = await this.store.find(id);
    if (row.lastResult?.status === "submitting" || (!skipCheck && this.checking.has(id))) throw reject("schedule_running", `schedule ${id} is running`);
    if (!row.watch || skipCheck || row.state === "cancelled") {
      await this.startByHand(id);
      return true;
    }
    // Held until its run is recorded: a check that comes due in between would find the same change again.
    this.checking.add(id);
    try {
      const finding = await this.look(row, row.watch);
      if (!finding) return false;
      await this.startByHand(id, finding);
      return true;
    } finally {
      this.checking.delete(id);
    }
  }

  private async startByHand(id: string, finding?: Finding): Promise<void> {
    if (this.full()) throw reject("schedule_busy", `${MAX_CONCURRENT_TRIGGERS} runs under way`);
    const occurrenceAt = new Date(this.deps.clock.now()).toISOString();
    const run = await this.begin(id, occurrenceAt, () => this.store.startNow(id, occurrenceAt), { finding, byHand: true });
    if (!run) throw reject("schedule_running", `schedule ${id} is running`);
    run.ended.catch((cause) => this.logger.warn("schedule.history_finish_failed", { id, occurrenceAt, ...errorFields(cause) }));
  }

  /** Re-evaluates persisted earliest work after a successful management mutation. */
  public async rearm(): Promise<void> {
    await this.arm();
  }

  private async arm(atLeast = 0): Promise<void> {
    if (!this.running) return;
    const rows = await this.store.listEnabled();
    if (!this.running) return;
    const earliest = rows[0];
    this.cancelTimer?.();
    this.cancelTimer = null;
    if (!earliest?.nextRunAt) return;
    this.wakeIn(Math.max(atLeast, Date.parse(earliest.nextRunAt) - this.deps.clock.now()));
  }

  private wakeIn(delay: number): void {
    this.cancelTimer = this.deps.timer(
      () => {
        this.cancelTimer = null;
        void this.wake();
      },
      Math.min(delay, MAX_TIMER_DELAY),
    );
  }

  /** Submits what is due and sets the timer for what comes next, also when the store failed: no other schedule may stop for it. */
  private async wake(): Promise<void> {
    if (!this.running) return;
    try {
      const all = await this.submitDue();
      await this.arm(all ? 0 : STORE_FAILED_WAIT);
    } catch (cause) {
      this.logger.error("schedule.wake_failed", { ...errorFields(cause) });
      if (this.running && !this.cancelTimer) this.wakeIn(STORE_FAILED_WAIT);
    }
  }

  /** True unless the store failed for one of the due occurrences, which then stays due. */
  private async submitDue(): Promise<boolean> {
    let all = true;
    const now = this.deps.clock.now();
    const rows = await this.store.listEnabled();
    for (const row of rows) {
      if (!this.running) break;
      const occurrenceAt = row.nextRunAt;
      if (occurrenceAt === null || Date.parse(occurrenceAt) > now) break;
      try {
        await this.submit(row, occurrenceAt);
      } catch (cause) {
        all = false;
        this.logger.error("schedule.submit_failed", { id: row.id, title: row.title, occurrenceAt, ...errorFields(cause) });
      }
    }
    return all;
  }

  private async submit(row: Schedule, occurrenceAt: string): Promise<void> {
    const quiet = row.purpose === "heartbeat" ? this.deps.heartbeats.quietUntil(conversationOf(row)) : undefined;
    if (quiet !== undefined) {
      await this.store.postpone(row.id, occurrenceAt, quiet);
      return;
    }
    if (row.watch) {
      const due = await this.store.takeCheck(row.id, occurrenceAt);
      if (due?.watch && !this.checking.has(due.id)) {
        this.checking.add(due.id);
        void this.check(due, due.watch, occurrenceAt)
          .catch((cause) => this.logger.warn("schedule.check_failed", { id: due.id, occurrenceAt, ...errorFields(cause) }))
          .finally(() => this.checking.delete(due.id));
      }
      return;
    }
    const key = triggerKey(row.id, occurrenceAt);
    if (this.live.has(key)) return;
    const owner: LiveTrigger = { admitted: false };
    // Register before claim: recovery must also recognize a claim whose write is still in flight.
    this.live.set(key, owner);
    const release = () => {
      if (this.live.get(key) === owner) this.live.delete(key);
    };
    let submitted = false;
    try {
      const claimed = await this.store.claim(row.id, occurrenceAt);
      if (!claimed) return;
      if (!this.running) {
        await this.store.finish(claimed.id, occurrenceAt, "interrupted", undefined, undefined, "runtime_closed");
        return;
      }
      if (this.full()) {
        await this.store.finish(claimed.id, occurrenceAt, "missed", undefined, undefined, "concurrency_limit");
        this.logger.warn("schedule.missed", { id: claimed.id, title: claimed.title, occurrenceAt, reason: "too_many_running" });
        return;
      }
      owner.admitted = true;
      submitted = true;
      void this.runTrigger(claimed, occurrenceAt)
        .catch((cause) => this.logger.warn("schedule.history_finish_failed", { id: claimed.id, occurrenceAt, ...errorFields(cause) }))
        .finally(release);
    } finally {
      if (!submitted) release();
    }
  }

  private full(): boolean {
    return [...this.live.values()].filter((trigger) => trigger.admitted).length >= MAX_CONCURRENT_TRIGGERS;
  }

  /** What is new since a watch was last dealt with. Nothing new is kept as seen at once, and starts no model. */
  private async look(row: Schedule, watch: ScheduleWatch): Promise<Finding | undefined> {
    const reading = watchReading(await this.deps.shell(row, watch.command));
    if (!this.running) return undefined;
    const seen = watched(watch, reading, new Date(this.deps.clock.now()).toISOString());
    const change = watchChange(watch, reading);
    if (change !== undefined) return { change, seen };
    await this.store.keepWatch(row.id, seen);
    return undefined;
  }

  /** One check of a watch that came due. Nothing new leaves no run. */
  private async check(row: Schedule, watch: ScheduleWatch, occurrenceAt: string): Promise<void> {
    const finding = await this.look(row, watch);
    if (!finding || this.full()) return;
    const run = await this.begin(row.id, occurrenceAt, () => this.store.startWatched(row.id, occurrenceAt, watch.command), { finding });
    await run?.ended;
  }

  /**
   * Starts a run outside a claim of the timer; undefined when `start` refuses it. A finding is kept as seen only once
   * its task has dealt with it, so one that got no turn (a restart, a failed model) is found again by the next check.
   */
  private async begin(
    id: string,
    occurrenceAt: string,
    start: () => Promise<Schedule | null>,
    { finding, byHand }: { finding?: Finding; byHand?: true },
  ): Promise<{ ended: Promise<void> } | undefined> {
    const key = triggerKey(id, occurrenceAt);
    // Asked for twice in one millisecond: the first is under way, and its place must not be given up with the second.
    if (this.live.has(key)) return undefined;
    // No await between the callers' `full()` and this: the place is taken in the same step it was found free.
    const owner: LiveTrigger = { admitted: true };
    this.live.set(key, owner);
    const release = () => {
      if (this.live.get(key) === owner) this.live.delete(key);
    };
    let started: Schedule | null;
    try {
      started = await start();
    } catch (cause) {
      release();
      throw cause;
    }
    if (!started) {
      release();
      return undefined;
    }
    const ended = this.runTrigger(started, occurrenceAt, { change: finding?.change, byHand })
      .then((dealtWith) => (dealtWith && finding ? this.store.keepWatch(id, finding.seen) : undefined))
      .finally(release);
    return { ended };
  }

  /** Runs one occurrence to its end; true when somebody dealt with it, false when it never got that far. */
  private async runTrigger(row: Schedule, occurrenceAt: string, { change, byHand }: { change?: string; byHand?: true } = {}): Promise<boolean> {
    const heartbeat = row.purpose === "heartbeat";
    const conversation = heartbeat ? conversationOf(row) : "";
    const { heartbeats } = this.deps;
    // A heartbeat that may not speak now does its work in the background, where only urgent findings are passed on.
    const background = row.delivery === "silent" || (heartbeat && !heartbeats.gate(conversation).open);
    const detail = { id: row.id, title: row.title, occurrenceAt };
    this.logger.info("schedule.fired", { ...detail, ...(background ? { background: true } : {}), ...(byHand ? { byHand } : {}) });
    const found = change ?? (byHand && row.watch ? uncheckedWatch(row.watch) : undefined);
    const prompt = found === undefined ? row.prompt : `${row.prompt}\n\n${found}`;
    const plan = { title: row.title, prompt: row.prompt, owner: heartbeat && this.deps.isOwner(contextOf(row)) };
    const text = heartbeat
      ? background
        ? backgroundHeartbeat(plan, heartbeats.summary(conversation))
        : conversationHeartbeat(plan, heartbeats.summary(conversation, true))
      : background
        ? `定时任务「${row.title}」\n${prompt}`
        : `计划「${row.title}」${change !== undefined ? "查到了变化" : byHand ? "由主人手动执行" : "到期了"}。\n${prompt}`;
    const event = buildDueEvent(row, occurrenceAt, this.deps.clock.now(), text);
    if (background) return this.runInBackground(row, occurrenceAt, event, detail);
    const options: DueOptions = {
      trigger: true,
      ifBusy: heartbeat ? "reject" : "defer",
      delivery: "channel",
      // Heartbeats need their own conversation to find follow-ups. Ordinary scheduled tasks keep
      // event-only history; Core still separates user messages from either background turn.
      ...(heartbeat ? { historyMode: "conversation" as const } : {}),
    };
    let status: Outcome;
    let notified: boolean | undefined;
    let error: { name: string; message: string } | undefined;
    let reason: ScheduleRunReason | undefined;
    try {
      const messenger = this.deps.messenger;
      const report = messenger.postAndReport
        ? await messenger.postAndReport(event, {
            ...options,
            onTurnStart: (turn) => this.store.started(row.id, occurrenceAt, turn),
          })
        : void (await messenger.post(event, options));
      status = outcomeOf(report, heartbeat);
      if (report?.outcome) notified = report.outcome.delivered;
      if (heartbeat && notified) heartbeats.spoke(conversation);
      if (status === "failed") {
        error = { name: "TurnFailed", message: "turn_failed" };
        reason = "turn_failed";
      } else if (status === "interrupted") reason = report?.kind === "closed" ? "runtime_closed" : "turn_aborted";
    } catch (cause) {
      status = row.purpose === "heartbeat" && cause instanceof Error && cause.name === "AgentBusyError" ? "missed" : "failed";
      reason = status === "missed" ? "conversation_busy" : "submission_failed";
      error = cause instanceof Error ? { name: cause.name, message: cause.message } : { name: "Error", message: String(cause) };
    }
    await this.finish(row, occurrenceAt, detail, status, error, notified, reason);
    return status === "completed" || status === "accepted" || reason === "turn_aborted";
  }

  /**
   * A silent schedule: a background task on the task model instead of a turn of its conversation, whose bot hears of
   * it only when the run finds something worth telling. Each run carries on from the previous run's report.
   */
  private async runInBackground(row: Schedule, occurrenceAt: string, event: EventRecord, detail: Record<string, string>): Promise<boolean> {
    let status: Outcome;
    let notified: boolean | undefined;
    let error: { name: string; message: string } | undefined;
    let reason: ScheduleRunReason | undefined;
    let why: string | undefined;
    try {
      const result = await this.deps.tasks.runScheduled(event, {
        instruction: event.text,
        title: row.title,
        ...(row.agent ? { agent: row.agent } : {}),
        ...(row.groupId ? { group: row.groupId } : {}),
        key: `schedule:${row.id}:${occurrenceAt}`,
        heartbeat: row.purpose === "heartbeat",
        previous: await this.store.latestTaskId(row.id),
        ...(row.requesters?.length ? { requesters: row.requesters } : {}),
        onStart: (task) => this.store.started(row.id, occurrenceAt, { taskId: task.taskId, startedAt: new Date(task.startedAt).toISOString() }),
      });
      if (result.kind === "closed") {
        status = "interrupted";
        reason = "runtime_closed";
      } else {
        const task = result.task;
        notified = task.notification === "delivered";
        status = task.status === "succeeded" ? "completed" : task.status === "failed" ? "failed" : "interrupted";
        if (task.status === "failed") reason = "task_failed";
        else if (task.status === "cancelled") reason = "task_stopped";
        else if (task.status === "unknown") reason = "task_unconfirmed";
        // What the run said went wrong (user, 2026-12-20: schedule_list only ever said task_failed).
        if (task.status === "failed" || task.status === "unknown") why = firstLine(task.result);
        if (status === "failed") error = { name: "TaskFailed", message: why ?? "task_failed" };
      }
    } catch (cause) {
      status = "failed";
      reason = "submission_failed";
      error = cause instanceof Error ? { name: cause.name, message: cause.message } : { name: "Error", message: String(cause) };
    }
    await this.finish(row, occurrenceAt, detail, status, error, notified, reason, why);
    // A task that ran and failed is handed to the conversation's bot, which takes it from there.
    return reason !== "submission_failed" && reason !== "runtime_closed";
  }

  private async finish(
    row: Schedule,
    occurrenceAt: string,
    detail: Record<string, string>,
    status: Outcome,
    error: { name: string; message: string } | undefined,
    notified: boolean | undefined,
    reason: ScheduleRunReason | undefined,
    why?: string,
  ): Promise<void> {
    await this.store.finish(row.id, occurrenceAt, status, error, notified, reason, why);
    if (status === "completed" || status === "accepted") this.logger.info("schedule.finished", { ...detail, result: status });
    else this.logger.warn("schedule.finished", { ...detail, result: status, ...(error ? { error: error.message } : {}) });
  }
}

function triggerKey(id: string, occurrenceAt: string): string {
  return JSON.stringify([id, occurrenceAt]);
}

/**
 * The durable result of one submitted occurrence. `undelivered` only when the turn tried to send and nothing got
 * through; a turn that chose to say nothing (handed the work to a background task, or had nothing new) completed, and
 * `notified: false` says nothing was sent. Unknown outcomes stay `accepted`.
 */
function outcomeOf(report: PostReport, heartbeat: boolean): Outcome {
  if (report?.kind === "closed") return "interrupted";
  if (report?.kind !== "run" || !report.outcome) return "accepted";
  if (report.outcome.status === "failed") return "failed";
  if (report.outcome.status === "aborted") return "interrupted";
  return report.outcome.delivered || heartbeat || !report.outcome.sendAttempted ? "completed" : "undelivered";
}

/** The conversation a schedule belongs to, as heartbeats, memory and tasks name it. */
export function conversationOf(row: Schedule): string {
  return channelStorageDirectory(contextOf(row));
}

function contextOf(row: Schedule): ChannelContext {
  return contextFromRecord(buildDueEvent(row, "", 0, ""))!;
}

function channelTypeOf(type: string) {
  return type === "direct" ? CHANNEL_TYPE.direct : CHANNEL_TYPE.text;
}

function buildDueEvent(row: Schedule, occurrenceAt: string, now: number, text: string): EventRecord<"schedule.due"> {
  // A direct schedule names its private chat's user, so the run lands in that same conversation.
  const userId = row.type === "direct" ? directUserId(row.platform, row.channelId, row.userId) : undefined;
  return {
    eventType: "schedule.due",
    platform: row.platform,
    selfId: row.selfId,
    timestamp: now,
    channel: { id: row.channelId, type: channelTypeOf(row.type) },
    ...(userId ? { user: { id: userId } } : {}),
    text,
    schedule: { id: row.id, title: row.title, kind: row.kind, scheduledFor: occurrenceAt },
    // Later heartbeats see this run's process and conclusions under this label, not the one-time prompt.
    ...(row.purpose === "heartbeat" ? { historyNote: `之前的一次心跳检查（计划「${row.title}」）` } : {}),
  };
}

/** The first line of a run's result: the reason a failed one gives. */
function firstLine(result: string | undefined): string | undefined {
  const line = result
    ?.split("\n")
    .find((item) => item.trim())
    ?.trim();
  return line || undefined;
}
