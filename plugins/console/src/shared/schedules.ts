/** Read-only view of persisted tasks in the current runtime, across all conversations. */
export interface ScheduledTask {
  id: string;
  revision: string;
  title: string;
  prompt: string;
  /** What the heartbeats of its conversation look after; only on a heartbeat. */
  watching?: { what: string; state: string }[];
  /** The 子 bot that does it in the background; null: the conversation's bot. */
  agent: string | null;
  /** The group it belongs to, where its bot's results go; null: its conversation. */
  groupId: string | null;
  platform: string;
  selfId: string;
  channelId: string;
  type: "channel" | "guild" | "direct" | "shared";
  /** The command checked first each time it comes due, the task being done only when its output changed; null: done every time. */
  watch: { command: string; checkedAt?: string; problem?: string } | null;
  kind: "once" | "cron";
  at: string | null;
  cron: string | null;
  /** The IANA zone its cron is read in and its times are shown in. */
  timeZone: string;
  state: "enabled" | "paused" | "cancelled" | "completed";
  purpose?: "task" | "heartbeat";
  delivery: "channel" | "silent";
  nextRunAt: string | null;
  /** ISO times the schedule was created and last edited; absent from older servers. */
  createdAt?: string;
  updatedAt?: string;
  lastResult: {
    occurrenceAt: string;
    status: "submitting" | "accepted" | "completed" | "undelivered" | "failed" | "missed" | "interrupted";
    finishedAt?: string;
    notified?: boolean;
  } | null;
}

export interface SchedulesSnapshot {
  available: boolean;
  /** The configured zone; a plan in another one says so. */
  timeZone?: string;
  tasks: ScheduledTask[];
}

/** `POST /yesimbot/api/v1/schedules/run` with a plan's `id`: `started` is false when its check found nothing new; `skipCheck` runs it anyway. */
export interface ScheduleRunResult {
  started: boolean;
  task?: ScheduledTask;
}

/** Host observations of an occurrence; completion does not prove an external action succeeded. */
export interface ScheduleRun {
  id: string;
  scheduleId: string;
  occurrenceAt: string;
  recordedAt: string;
  queuedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  turnId?: string;
  /** The background task that ran a silent schedule. */
  taskId?: string;
  status: "queued" | "running" | "accepted" | "completed" | "undelivered" | "failed" | "missed" | "interrupted";
  purpose: "task" | "heartbeat";
  delivery: "channel" | "silent";
  notified?: boolean;
  /** Fixed safe description, without provider details or model output. */
  error?: { code: string; message: string };
}

export interface ScheduleRunsSnapshot {
  runs: ScheduleRun[];
  nextCursor: string | null;
  /** Recent terminal/unknown records; active receipts are retained in addition. */
  retainedLimit: number;
}
