import { isOwnerChat } from "@yesimbot/contracts/platforms";
import { errorFields, logger, type Clock, type Logger } from "@yesimbot/foundation";

import { CHANNEL_TYPE, type EventRecord } from "../messages/index.js";
import type { ScheduledRun, ScheduledRunResult } from "../tasks/manager.js";
import { scheduleHostState } from "./host-state.js";
import type { ScheduleRunReason } from "./run-history.js";
import { directUserId, ScheduleStore } from "./store.js";
import type { Schedule, ScheduleLastResult } from "./types.js";

/** Upper bound on concurrent Core trigger calls the scheduler admits. */
export const MAX_CONCURRENT_TRIGGERS = 5;

/** Node's largest reliable timeout delay; longer waits are re-evaluated in chunks. */
/** How much of a failed run's result a schedule keeps as its reason. */
const REASON_CHARS = 300;
const MAX_TIMER_DELAY = 0x7fffffff;

const HEARTBEAT_PROMPT = `这是一次定时心跳，不是用户刚发来的消息：一段空闲时间，用来替对方照看事情——交给你还没了结的、你答应过的、对方明显在意的。
先看本计划的内容、notes 里你记着在照看的事，以及对话里标着“之前的一次心跳检查”的经过，接着上次往下做，不从头重复。
能推进的就直接做：查实际状态，补上没做完的，把出了问题的修好或绕过去，权限和平时一样。
只有对方需要知道的结果或变化，或推进需要对方补充的信息，才以当前角色简短自然地说，先说结论，细节等对方追问；没有就用 finish 静默结束。不发“暂无更新”、问候或检查报告，不重复说过的，不因没人回应而催促，遵守对话里的免打扰和通知偏好。
群聊里只用本群可见的信息，不检查或公开私人邮箱、其他会话或个人私密记忆。`;

/** Outside the owner's web conversation a heartbeat stays inside its own conversation. */
const LOCAL_HEARTBEAT = "本计划只属于当前会话：不读取其他会话的记录，不把别处的待办搬到这里，不替别的会话建计划或主动联系。";

/** The owner's web conversation may look across the whole instance. */
const INSTANCE_HEARTBEAT =
  "这是主人的网页主对话，心跳照看的是整个实例：可以用 instance-admin 技能里的 instance_tasks 看各会话的后台任务，用 schedule_list（all=true）看各会话的定时任务，用 cross-chat 技能里的 list_conversations、read_conversation 看各群聊和私聊的近况，用已连接的服务（邮箱、日历等）看有没有要主人处理的事。失败、卡住的能接着做就接着做；只把需要主人知道或决定的事告诉主人，转述只带必要信息。不在别的会话里代主人发言，也不替别的会话创建计划或主动联系。";

/** A heartbeat's notes: the things the bot looks after, kept by the bot itself (OpenClaw's HEARTBEAT.md). */
const HEARTBEAT_NOTES = "你记着在照看的事";

/** Explicit: the heartbeat wakes the conversation's bot, which acts in the conversation as usual. */
const EXPLICIT_HEARTBEAT = "这是一次显式心跳：相当于在对话里把你叫醒，像平时一样在对话里活动。";

/**
 * A silent heartbeat runs in the background on the task model. The worker cannot speak: what is worth telling it
 * reports with `notify`, and the conversation's bot tells it.
 */
const BACKGROUND_HEARTBEAT = `这是一次定时心跳，在后台进行，对方看不到过程：一段空闲时间，用来替对方照看事情——交给你还没了结的、你答应过的、对方明显在意的。
开头有这个会话最近的聊天记录，可能还有本计划上一次执行的报告，连同本计划的内容和 notes 里你记着在照看的事一起看。
能推进的就直接做：查实际状态，补上没做完的，把出了问题的修好或绕过去。权限和平时一样；对外代表对方发言、难以撤销或要花钱的事，只有对方明确要求过才做。
群聊里只用本群可见的信息，不检查或公开私人邮箱、其他会话或个人私密记忆。`;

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

/** What the scheduler needs from its host besides the Store. */
export interface ScheduleSchedulerDeps {
  readonly messenger: DuePoster;
  /** Core's background tasks: a silent schedule runs there, on the task model. */
  readonly tasks: BackgroundRunner;
  readonly timer: ScheduleTimer;
  readonly clock: Clock;
  /** Outlives plugin reloads (the Core messenger): turns it admitted stay owned across a schedule-only reload. */
  readonly triggerHost?: object;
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
  private readonly live: Map<string, LiveTrigger>;
  private readonly logger: Logger;
  private cancelTimer: (() => void) | null = null;
  private running = false;

  public constructor(
    private readonly store: ScheduleStore,
    private readonly deps: ScheduleSchedulerDeps,
  ) {
    this.logger = deps.logger ?? logger("yesimbot.schedule");
    this.live = scheduleHostState(deps.triggerHost ?? deps.messenger, "triggers", () => new Map<string, LiveTrigger>());
  }

  /** Recovers persisted schedules, then arms the earliest due timer. */
  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const repairs = await this.store.recover(new Date(this.deps.clock.now()), (id, occurrenceAt) => this.live.has(triggerKey(id, occurrenceAt)));
    for (const repair of repairs ?? []) {
      const detail = { id: repair.id, title: repair.title, occurrenceAt: repair.occurrenceAt };
      if (repair.status === "replay") this.logger.info("schedule.replay_late", detail);
      else this.logger.warn(`schedule.${repair.status}`, detail);
    }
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

  /** Re-evaluates persisted earliest work after a successful management mutation. */
  public async rearm(): Promise<void> {
    await this.arm();
  }

  private async arm(): Promise<void> {
    if (!this.running) return;
    const rows = await this.store.listEnabled();
    if (!this.running) return;
    const earliest = rows[0];
    this.cancelTimer?.();
    this.cancelTimer = null;
    if (!earliest?.nextRunAt) return;
    const delay = Math.max(0, Date.parse(earliest.nextRunAt) - this.deps.clock.now());
    this.cancelTimer = this.deps.timer(
      () => {
        this.cancelTimer = null;
        void this.wake();
      },
      Math.min(delay, MAX_TIMER_DELAY),
    );
  }

  private async wake(): Promise<void> {
    if (!this.running) return;
    const now = this.deps.clock.now();
    const rows = await this.store.listEnabled();
    for (const row of rows) {
      if (!this.running) break;
      const occurrenceAt = row.nextRunAt;
      if (occurrenceAt === null || Date.parse(occurrenceAt) > now) break;
      const key = triggerKey(row.id, occurrenceAt);
      if (this.live.has(key)) continue;
      const owner: LiveTrigger = { admitted: false };
      // Register before claim: recovery must also recognize a claim whose write is still in flight.
      this.live.set(key, owner);
      const release = () => {
        if (this.live.get(key) === owner) this.live.delete(key);
      };
      let submitted = false;
      try {
        const claimed = await this.store.claim(row.id, occurrenceAt);
        if (!claimed) continue;
        if (!this.running) {
          await this.store.finish(claimed.id, occurrenceAt, "interrupted", undefined, undefined, "runtime_closed");
          continue;
        }
        if ([...this.live.values()].filter((trigger) => trigger.admitted).length >= MAX_CONCURRENT_TRIGGERS) {
          await this.store.finish(claimed.id, occurrenceAt, "missed", undefined, undefined, "concurrency_limit");
          this.logger.warn("schedule.missed", { id: claimed.id, title: claimed.title, occurrenceAt, reason: "too_many_running" });
          continue;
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
    await this.arm();
  }

  private async runTrigger(row: Schedule, occurrenceAt: string): Promise<void> {
    const event = buildDueEvent(row, occurrenceAt, this.deps.clock.now());
    const detail = { id: row.id, title: row.title, occurrenceAt };
    this.logger.info("schedule.fired", { ...detail, ...(row.delivery === "silent" ? { background: true } : {}) });
    if (row.delivery === "silent") return this.runInBackground(row, occurrenceAt, event, detail);
    const heartbeat = row.purpose === "heartbeat";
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
  }

  /**
   * A silent schedule: a background task on the task model instead of a turn of its conversation, whose bot hears of
   * it only when the run finds something worth telling. Each run carries on from the previous run's report.
   */
  private async runInBackground(row: Schedule, occurrenceAt: string, event: EventRecord, detail: Record<string, string>): Promise<void> {
    let status: Outcome;
    let notified: boolean | undefined;
    let error: { name: string; message: string } | undefined;
    let reason: ScheduleRunReason | undefined;
    let why: string | undefined;
    try {
      const result = await this.deps.tasks.runScheduled(event, {
        instruction: backgroundInstruction(row),
        title: row.title,
        ...(row.agent ? { agent: row.agent } : {}),
        ...(row.groupId ? { group: row.groupId } : {}),
        key: `schedule:${row.id}:${occurrenceAt}`,
        history: row.purpose === "heartbeat",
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
        status = task.status === "succeeded" || task.status === "waiting" ? "completed" : task.status === "failed" ? "failed" : "interrupted";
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

/** What a silent schedule's background run is told; its first line names the schedule (the console's task title). */
function backgroundInstruction(row: Schedule): string {
  const heartbeat = row.purpose === "heartbeat";
  const scope = isOwnerChat(row.platform, row.type) ? INSTANCE_HEARTBEAT : LOCAL_HEARTBEAT;
  const notes = row.notes ? `\n\n${heartbeat ? HEARTBEAT_NOTES : "你之前执行这个任务时记下的做法（先照着试）"}：\n${row.notes}` : "";
  return heartbeat
    ? `心跳检查「${row.title}」\n${BACKGROUND_HEARTBEAT}\n${scope}\n\n本计划的内容：\n${row.prompt}${notes}\n\n${heartbeatNotesRule(`schedule_update（id: ${row.id}）`)}`
    : `定时任务「${row.title}」\n${row.prompt}${notes}\n\n做完后，如果这次摸清了有效做法或要避开的坑，用 schedule_update（id: ${row.id}）的 notes 换成简短步骤：用哪个工具、点哪里、避开什么。不要记录密码、cookie、token 或验证码。`;
}

function channelTypeOf(type: string) {
  return type === "direct" ? CHANNEL_TYPE.direct : CHANNEL_TYPE.text;
}

function buildDueEvent(row: Schedule, occurrenceAt: string, now: number): EventRecord<"schedule.due"> {
  // A direct schedule names its private chat's user, so the run lands in that same conversation.
  const userId = row.type === "direct" ? directUserId(row.platform, row.channelId, row.userId) : undefined;
  const notes = row.notes ? `\n\n${row.purpose === "heartbeat" ? HEARTBEAT_NOTES : "你之前执行这个任务时记下的做法（先照着试）"}：\n${row.notes}` : "";
  return {
    eventType: "schedule.due",
    platform: row.platform,
    selfId: row.selfId,
    timestamp: now,
    channel: { id: row.channelId, type: channelTypeOf(row.type) },
    ...(userId ? { user: { id: userId } } : {}),
    text:
      `${row.purpose === "heartbeat" ? HEARTBEAT_PROMPT + "\n" + (isOwnerChat(row.platform, row.type) ? INSTANCE_HEARTBEAT : LOCAL_HEARTBEAT) + "\n" + EXPLICIT_HEARTBEAT + "\n" : ""}Schedule "${row.title}" is due.\n${row.prompt}${notes}\n\n` +
      (row.purpose === "heartbeat"
        ? heartbeatNotesRule(`schedule-edit 技能里的 schedule_update（id: ${row.id}）`)
        : `做完后，如果这次摸清了有效做法或要避开的坑，用 schedule-edit 技能里的 schedule_update（id: ${row.id}）把 notes 换成简短步骤：用哪个工具、点哪里、避开什么。不要记录密码、cookie、token 或验证码。`),
    schedule: { id: row.id, title: row.title, kind: row.kind, scheduledFor: occurrenceAt },
    // Later heartbeats see this run's process and conclusions under this label, not the one-time prompt.
    ...(row.purpose === "heartbeat" ? { historyNote: `之前的一次心跳检查（计划「${row.title}」）` } : {}),
  };
}

/** How a heartbeat keeps its notes, the things it looks after. */
function heartbeatNotesRule(tool: string): string {
  return `你在照看的事有增减（新接下的、已经了结的），用 ${tool} 整段替换 notes，下次心跳接着用。`;
}

/** The first line of a run's result: the reason a failed one gives. */
function firstLine(result: string | undefined): string | undefined {
  const line = result
    ?.split("\n")
    .find((item) => item.trim())
    ?.trim();
  return line ? (line.length > REASON_CHARS ? `${line.slice(0, REASON_CHARS)}…` : line) : undefined;
}
