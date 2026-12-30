import { PLATFORMS } from "@yesimbot/contracts/platforms";
import { AppError, defineErrors, toToolResult, type ToolFailure } from "@yesimbot/foundation";

/** The chats heartbeats run in, from the platform table (for example 「QQ 会话和网页私聊」). */
export const HEARTBEAT_CHATS = [
  ...PLATFORMS.filter((platform) => platform.heartbeat).map((platform) => `${platform.label} 会话`),
  ...PLATFORMS.filter((platform) => platform.ownerChat).map((platform) => `${platform.label}私聊`),
].join("和");

/** Where to go to create one (for example 「该 QQ 会话或网页私聊」). */
export const HEARTBEAT_TARGETS = [
  ...PLATFORMS.filter((platform) => platform.heartbeat).map((platform) => `该 ${platform.label} 会话`),
  ...PLATFORMS.filter((platform) => platform.ownerChat).map((platform) => `${platform.label}私聊`),
].join("或");

export const SCHEDULE_ERRORS = defineErrors({
  invalid_schedule: {
    model:
      "定时任务的内容不符合要求：标题最长 120 字，提示词最长 16000 字；at 须是未来的 RFC 3339 时刻，cron 须是五段式且相邻两次执行的间隔不短于 cron 参数说明里的最短间隔；二者只能给一个；timeZone 须是 IANA 时区名。请修正后重试。",
    user: "定时任务的内容不符合要求。",
    status: 400,
  },
  schedule_agent_invalid: {
    model: "agent 要写一个已有的 bot 的名字（先用 task_status 看），交给别的 bot 的计划在后台执行，delivery 不能是 channel；没有保存。",
    user: "没有这个 Bot，或它的计划不能直接在对话里执行。",
    status: 400,
  },
  invalid_purpose: { model: "purpose 只能是 task 或 heartbeat。", user: "任务用途不正确。", status: 400 },
  heartbeat_unsupported: {
    model: `心跳仅支持${HEARTBEAT_CHATS}的周期任务。请先明确要接收心跳的目标会话，再到${HEARTBEAT_TARGETS}中创建；当前会话不能创建或改成心跳。`,
    user: `心跳仅支持${HEARTBEAT_CHATS}。`,
    status: 400,
  },
  heartbeat_requires_recurring: { model: "心跳必须使用周期规则 cron，不能使用一次性规则 at。", user: "心跳必须是周期任务。", status: 400 },
  schedule_watch_invalid: {
    model: "watch 只能配合 cron 的普通任务（不能用于心跳和一次性任务），命令最长 4000 字；没有保存。",
    user: "检查命令只能用在重复执行的普通任务上，最长 4000 字。",
    status: 400,
  },
  schedule_watch_failed: {
    model: "watch 的命令试运行没有成功，没有保存。先用命令工具把它调通，让它正常退出并只输出要关心的内容，再保存。",
    user: "检查命令试运行没有成功，没有保存。",
    status: 400,
  },
  schedule_limit_reached: { model: "当前会话启用的定时任务已达上限，请先取消或暂停一些再创建。", user: "当前会话的定时任务已达上限。", status: 409 },
  schedule_not_found: { model: "没有这个定时任务，用 schedule_list（all=true）查 id。", user: "找不到这个定时任务。", status: 404 },
  invalid_schedule_state: { model: "定时任务当前的状态不允许这个操作。", user: "定时任务当前的状态不允许这个操作。", status: 409 },
  schedule_running: { model: "这个计划正在执行，等它结束再执行。", user: "这个计划正在执行。", status: 409 },
  schedule_busy: { model: "同时执行的计划已达上限，等其他计划结束再执行。", user: "同时执行的计划已达上限，请稍后再试。", status: 409 },
  schedule_not_over: {
    model: "只能删除已完成或已取消、并且没有正在执行的计划，没有删除。还启用或暂停着的，确定不要了先用 schedule_update 的 state=cancelled 取消。",
    user: "只能删除已完成或已取消的定时任务。",
    status: 409,
  },
  invalid_schedule_cursor: { model: "before 不是上次返回的 nextCursor。", user: "执行记录翻页失败，请刷新后再试。", status: 400 },
  schedule_changed: { model: "定时任务已被修改，请重新读取后再改。", user: "定时任务已被修改，请刷新后再试。", status: 409 },
  schedules_unavailable: { model: "定时任务服务暂时不可用。", user: "定时任务服务暂时不可用。", status: 503 },
});

const REJECTIONS: ReadonlySet<string> = new Set<ScheduleRejectionCode>([
  "invalid_schedule",
  "schedule_agent_invalid",
  "invalid_purpose",
  "heartbeat_unsupported",
  "heartbeat_requires_recurring",
  "schedule_watch_invalid",
  "schedule_watch_failed",
  "schedule_limit_reached",
  "schedule_not_found",
  "invalid_schedule_state",
  "schedule_not_over",
  "schedule_running",
  "schedule_busy",
]);

export type ScheduleRejectionCode = Exclude<keyof typeof SCHEDULE_ERRORS, "schedule_changed" | "schedules_unavailable" | "invalid_schedule_cursor">;

/** What a tool returns for a refusal made before anything was written. */
export type ScheduleToolRejection = ToolFailure & {
  executionStatus: "not_started";
  changed: false;
  /** What a watch's trial run ended with. */
  watch?: string;
};

/** A refusal by a schedule guard before any database write; `detail` goes to the logs only. */
export function reject(code: ScheduleRejectionCode, detail: string): AppError {
  return new AppError(code, { effect: "none", detail });
}

/** True for the refusals `reject` raises; I/O failures and post-write failures never match. */
export function isRejection(cause: unknown): cause is AppError {
  return cause instanceof AppError && REJECTIONS.has(cause.code) && cause.effect === "none";
}

export function rejectionResult(cause: AppError): ScheduleToolRejection {
  const watch = cause.code === "schedule_watch_failed" ? cause.detail : undefined;
  return { ...toToolResult(cause), executionStatus: "not_started", changed: false, ...(watch ? { watch } : {}) };
}
