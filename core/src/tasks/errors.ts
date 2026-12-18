import { AppError, defineErrors, errorEntry, type ErrorEffect } from "@yesimbot/foundation";

import { MAX_AGENTS } from "./agents.js";
import { MAX_TASK_AFTER, MIN_TASK_MINUTES } from "./limits.js";

/** Background tasks: delegations refused before anything ran, task operations, and why a worker stopped. */
export const TASK_ERRORS = defineErrors({
  task_time_limit_required: {
    model: "委派时要写 timeLimitMinutes：预计这件事要多少分钟。到时任务不会停，只会提醒你。",
    user: "委派时要写预计用时。",
    status: 400,
  },
  task_time_limit_invalid: {
    model: `时间限制要是不小于 ${MIN_TASK_MINUTES}、不超过设置上限的整数（分钟），范围见工具说明。`,
    user: "时间限制超出允许的分钟数。",
    status: 400,
  },
  task_not_running: {
    model: "这个任务现在没有在运行，不需要延长；要它接着做就用 task_control 的 update 补充说明。",
    user: "这个任务现在没有在运行。",
    status: 409,
  },
  task_instruction_html: {
    model:
      "委派说明里有整段 HTML，没有创建任务。渲染不需要后台：自己调用渲染工具，把完整 HTML 直接作为参数传入。确实要后台处理这段 HTML，就先写进工作目录，说明里只给路径。",
    user: "委派说明里有整段 HTML，没有创建任务。",
    status: 400,
  },
  task_continuation_limit: {
    model: "这项工作已经连续接续到设置的次数仍未完成。不要再委派；向用户说明已完成的部分、卡在哪里和建议的下一步。",
    user: "这项工作已经连续接续到设置的次数仍未完成。",
    status: 409,
  },
  task_agent_unknown: {
    model: "没有叫这个名字的 bot，没有创建任务。先用 task_status 看已有的 bot；没有合适的，先用 task_agent 配置一个再委派。",
    user: "没有这个 bot。",
    status: 404,
  },
  task_agent_config_required: {
    model: "这是一个新的子 bot：要写清 duty（它负责哪项工作），没有保存。",
    user: "新的子 bot 要写明职责。",
    status: 400,
  },
  task_agent_model_required: {
    model: "新建 bot 时要用 model 选它的默认模型，没有保存。",
    user: "要选择默认模型。",
    status: 400,
  },
  task_agent_limit: {
    model: `已经有 ${MAX_AGENTS} 个子 bot，没有再新建。把这件事交给职责最接近的已有子 bot（可以用 task_agent 改写它的职责和工具），先用 task_status 看它们。`,
    user: "子 bot 已经太多了。",
    status: 409,
  },
  task_agent_name_taken: {
    model: "已经有另一种类型的 bot 叫这个名字，没有保存。换一个名字。",
    user: "已经有 bot 叫这个名字。",
    status: 409,
  },
  task_character_unavailable: {
    model: "现在不能配置普通 bot（角色扮演没有开启），没有保存。可以改用子 bot，或请主人在网页里开启角色扮演。",
    user: "角色扮演没有开启，不能配置普通 Bot。",
    status: 409,
  },
  task_character_config: {
    model: "普通 bot 新建时要写 persona（它的 SOUL.md），不配 tools 和 computer：它在后台能用全部工具。没有保存。",
    user: "普通 Bot 要写人设，不单独配工具和电脑。",
    status: 400,
  },
  task_character_main: {
    model: "这就是你自己，不能这样委派或修改。改人设用 update_role_card，改做事约定用 update_instructions。",
    user: "这是主 Bot。",
    status: 409,
  },
  task_avatar_unreadable: {
    model: "avatar 读不到，没有保存。avatar 填聊天里图片的 asset:// 地址（如 [图片：asset://…] 里的那个）。",
    user: "读不到这张头像图片。",
    status: 400,
  },
  task_avatar_invalid: {
    model: "avatar 不是 5 MiB 以内的 PNG、JPEG 或 WebP 图片，没有保存。",
    user: "头像要是 5 MiB 以内的 PNG、JPEG 或 WebP 图片。",
    status: 400,
  },
  task_avatar_unavailable: {
    model: "现在不能给子 bot 设头像（网页控制台没有开启），没有保存。",
    user: "网页控制台没有开启，不能设头像。",
    status: 409,
  },
  task_agent_computer_unknown: {
    model: "没有这台电脑，没有保存。computer 填已接入电脑的编号；不让它用电脑就不填。",
    user: "没有这台电脑。",
    status: 400,
  },
  task_agent_engine_fixed: {
    model: "子 bot 建好后不能换类型（engine），没有保存。要换类型就新建一个子 bot。",
    user: "子 bot 的类型建好后不能改。",
    status: 409,
  },
  task_agent_workspace_required: {
    model: "claude、codex 类型的子 bot 要有 computer 和 workspace（它在那台电脑上的项目目录），没有保存。",
    user: "Claude Code / Codex 类型的子 bot 要选电脑并填工作目录。",
    status: 400,
  },
  task_coding_no_computer: {
    model: "没有当前可用的电脑，没有执行。先用 computer_switch 看有哪些电脑、是否在线。",
    user: "没有可用的电脑。",
    status: 409,
  },
  task_coding_client_old: {
    model: "这台电脑的客户端需要更新才能管理 Claude Code / Codex 会话，没有执行；请主人更新电脑客户端。",
    user: "电脑客户端需要更新。",
    status: 409,
  },
  task_coding_target: {
    model: "没有执行：接着已有会话要写 id 和 cli；新会话要写 cli、project（项目目录）和 message。",
    user: "缺少会话信息。",
    status: 400,
  },
  task_coding_unavailable: {
    model: "电脑上的后台命令没有跑起来（电脑不在线，或客户端拒绝了），没有执行。",
    user: "电脑不在线，或客户端不能运行后台命令。",
    status: 503,
  },
  task_coding_update: {
    model:
      "这个任务是电脑上的 Claude Code / Codex 在做，运行中不能用 update 补充：交给 bot 的，等这一轮结束再 update，或用 task_create 带上它的会话编号（session），会排在这一轮之后接着做；直接给会话发消息用 coding_session_send。",
    user: "这个任务是电脑上的编程会话，不能补充说明。",
    status: 409,
  },
  task_session_choice: {
    model:
      "要写在哪个会话里做：接着这个 bot 已有的会话写 session（会话编号，见 task_status），新开一个写 sessionTitle（这件事的标题），两者只写一个。没有创建任务。",
    user: "要选一个会话，或者新建一个。",
    status: 400,
  },
  task_session_unknown: {
    model: "没有这个会话，或者它不是这个 bot 的。先用 task_status 看这个 bot 的会话编号；没有合适的就用 sessionTitle 新开一个。",
    user: "没有这个会话。",
    status: 404,
  },
  task_session_change: { model: "改标题写 title，归档写 archived，两者只写一个。", user: "要改标题或归档。", status: 400 },
  task_after_invalid: {
    model: `after 只能填本会话已有任务的编号，最多 ${MAX_TASK_AFTER} 个，没有创建任务。先用 task_status 查编号再试。`,
    user: "要等待的任务不存在。",
    status: 400,
  },
  task_model_not_allowed: {
    model: "子 Bot 所选的模型已不在可用列表中，请检查模型设置。",
    user: "子 Bot 所选的模型已不在可用列表中，请检查模型设置。",
    status: 400,
  },
  task_model_unavailable: { model: "子 Bot 的模型当前不可用，请检查模型设置。", user: "子 Bot 的模型当前不可用，请检查模型设置。", status: 503 },
  task_not_found: { model: "找不到这个任务。", user: "找不到这个任务。", status: 404 },
  task_already_finished: { model: "这个任务已经结束了。", user: "这个任务已经结束了。", status: 409 },
  task_service_stopping: { model: "后台任务服务正在停止。", user: "服务正在重启，稍后再试。", status: 503, retryable: true },
  task_handoff_note_invalid: { model: "交还说明要是不超过 8000 字的文字。", user: "交还说明太长了。", status: 400 },
  task_handoff_stale: { model: "这次交接已结束或已更新。", user: "这次交接已结束或已更新，请刷新任务状态。", status: 409 },
  task_handoff_not_ready: { model: "电脑还没交还或不在线。", user: "请先交还电脑并确认它在线。", status: 409 },
  task_queue_full: { model: "未完成的后台任务太多，先等一些结束。", user: "还没做完的任务太多了。", status: 429 },
  task_store_invalid: { model: "任务记录文件已损坏。", user: "任务记录文件已损坏。", status: 500 },
  task_cancelled: { model: "任务已取消。", user: "任务已取消。", status: 409 },
  task_tool_denied: { model: "后台代理不能用这个工具。", user: "这个 Bot 不能用这个工具。", status: 403 },
  task_conversation_missing: { model: "任务所属会话不存在，未能继续执行。", user: "任务所属会话不存在，未能继续执行。", status: 404 },
  task_bot_unavailable: { model: "任务所属机器人当前不可用。", user: "任务所属机器人当前不可用。", status: 503 },
  task_session_archived: { model: "任务所属会话已归档，未继续执行。", user: "任务所属会话已归档，未继续执行。", status: 409 },
  task_worker_report_missing: { model: "后台代理没有提交有效任务报告。", user: "Bot 没有提交有效的报告。", status: 500 },
  task_worker_turn_failed: { model: "后台代理执行中断。", user: "Bot 做到一半中断了。", status: 500 },
  task_worker_budget_exceeded: { model: "任务达到上下文预算，已停止继续请求。", user: "任务达到上下文预算。", status: 413 },
});

/** Refusals a task tool answers as a result instead of failing: nothing ran, and the model gets the registered advice. */
const REFUSALS: ReadonlySet<string> = new Set<string>([
  TASK_ERRORS.task_time_limit_required,
  TASK_ERRORS.task_time_limit_invalid,
  TASK_ERRORS.task_not_running,
  TASK_ERRORS.task_instruction_html,
  TASK_ERRORS.task_continuation_limit,
  TASK_ERRORS.task_after_invalid,
  TASK_ERRORS.task_session_choice,
  TASK_ERRORS.task_session_unknown,
  TASK_ERRORS.task_session_change,
  TASK_ERRORS.task_agent_unknown,
  TASK_ERRORS.task_agent_config_required,
  TASK_ERRORS.task_agent_model_required,
  TASK_ERRORS.task_agent_limit,
  TASK_ERRORS.task_agent_name_taken,
  TASK_ERRORS.task_character_unavailable,
  TASK_ERRORS.task_character_config,
  TASK_ERRORS.task_character_main,
  TASK_ERRORS.task_avatar_unreadable,
  TASK_ERRORS.task_avatar_invalid,
  TASK_ERRORS.task_avatar_unavailable,
  TASK_ERRORS.task_agent_computer_unknown,
  TASK_ERRORS.task_agent_engine_fixed,
  TASK_ERRORS.task_agent_workspace_required,
  TASK_ERRORS.task_coding_no_computer,
  TASK_ERRORS.task_coding_client_old,
  TASK_ERRORS.task_coding_update,
  TASK_ERRORS.task_coding_target,
  TASK_ERRORS.task_model_not_allowed,
  TASK_ERRORS.task_model_unavailable,
]);

/** Why a worker stopped, named in the task result with its own sentence; anything else is `worker_failed`. */
const REPORTED: ReadonlySet<string> = new Set<string>([
  TASK_ERRORS.task_model_not_allowed,
  TASK_ERRORS.task_model_unavailable,
  TASK_ERRORS.task_conversation_missing,
  TASK_ERRORS.task_bot_unavailable,
  TASK_ERRORS.task_session_archived,
  TASK_ERRORS.task_worker_report_missing,
  TASK_ERRORS.task_worker_turn_failed,
  TASK_ERRORS.task_coding_unavailable,
]);

export type TaskErrorCode = (typeof TASK_ERRORS)[keyof typeof TASK_ERRORS];

/** A task error; by default nothing happened yet. */
export function taskError(code: TaskErrorCode, options: { readonly detail?: string; readonly cause?: unknown; readonly effect?: ErrorEffect } = {}): AppError {
  return new AppError(code, { effect: "none", ...options });
}

export function isTaskRefusal(cause: unknown): cause is AppError {
  return cause instanceof AppError && REFUSALS.has(cause.code);
}

/** `<sentence> [<code>]` for a failure the task result names, or `undefined`. */
export function reportedTaskFailure(cause: unknown): string | undefined {
  if (!(cause instanceof AppError) || !REPORTED.has(cause.code)) return undefined;
  return `${errorEntry(cause.code)!.model} [${cause.code}]`;
}
