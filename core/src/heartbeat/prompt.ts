import { isOwnerChat } from "@yesimbot/contracts/platforms";

const CARE =
  "一段空闲时间，用来替对方照看事情：接着上次往下做，能推进的直接做，查实际状态，补上没做完的，修好出了问题的。对外代表对方发言、难以撤销或要花钱的事，对方明确要求过才做。";

/** Outside the owner's web conversation a heartbeat stays inside its own conversation. */
const HERE = "只看本会话的事，只用本会话的信息：不查别的会话和私人邮箱，也不联系别的会话。";

/** The owner's web conversation looks across the whole instance. */
const INSTANCE =
  "这是主人的网页对话，照看的是整个实例：各会话的后台任务（instance_tasks）、定时任务（schedule_list，all=true）、群聊和私聊的近况（list_conversations、read_conversation）、已连接的邮箱和日历。不在别的会话里代主人发言，也不替别的会话建计划。";

const UPDATE = "照看的事有增减或进展，就用 pin 更新，下次接着用。";

/** The one measure of what a heartbeat finds: for the run that reports it, and for the bot that tells it. */
export const WORTH_TELLING =
  "对方知道了会去做点什么、会改变决定，或正等着的结果，才值得说。检查过什么、一切照常、没有变化、你能处理的或按约定不处理的，都不说。";

export interface HeartbeatPlan {
  readonly title: string;
  readonly prompt: string;
  readonly platform: string;
  readonly type: string;
}

/** A heartbeat in the background; its first line names the plan (the console's task title). */
export function backgroundHeartbeat(plan: HeartbeatPlan, summary: string): string {
  return [
    `心跳检查「${plan.title}」\n这是一次定时心跳，在后台进行。${CARE}\n${isOwnerChat(plan.platform, plan.type) ? INSTANCE : HERE}`,
    `本计划的内容：\n${plan.prompt}`,
    summary,
    UPDATE,
  ].join("\n\n");
}

/** A heartbeat that wakes the conversation's bot in the conversation. */
export function conversationHeartbeat(plan: HeartbeatPlan, summary: string): string {
  const scope = isOwnerChat(plan.platform, plan.type) ? `${INSTANCE}这些工具在 instance-admin 和 cross-chat 技能里。` : HERE;
  return [
    `定时心跳「${plan.title}」，不是对方刚发来的消息。${CARE}\n${scope}\n${WORTH_TELLING}说就先说结论，只说那件事，细节等对方追问；没有就用 finish 静默结束。`,
    `本计划的内容：\n${plan.prompt}`,
    summary,
    UPDATE,
  ].join("\n\n");
}
