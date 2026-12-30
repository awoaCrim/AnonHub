import type { AgentTool } from "@yesimbot/agent-runtime";
import { formatForModel } from "@yesimbot/foundation";

import type { ConversationReadOptions } from "../conversations/index.js";
import type { MessageRecord } from "../messages/index.js";
import type { ContextRegionReview, ContextRegionReviewInput } from "../runtimes/region-review.js";
import { messageInConversation } from "./evidence.js";
import { renderDirectory } from "./render.js";
import { createRecallTool, createRememberTool, type MemoryToolOptions } from "./tools.js";

export interface RegionReviewDeps extends MemoryToolOptions {
  readonly readConversation: (options: ConversationReadOptions) => Promise<MessageRecord[]>;
}

/** The main model's last look at a range before Magic Context summarizes it, on the persisted originals of that range. */
export async function prepareRegionReview(deps: RegionReviewDeps, range: ContextRegionReviewInput): Promise<ContextRegionReview | undefined> {
  const { context, channels, store, clock } = deps;
  const ids = new Set(range.messageIds);
  const messages = (await deps.readConversation({ from: range.sourceStartAt, to: range.sourceEndAt })).filter(
    (message) => ids.has(message.messageId) && messageInConversation(message, context),
  );
  if (!messages.length) return undefined;
  range.signal.throwIfAborted();
  const notes = store.notes(await channels());
  const first = messages[0]!;
  const last = messages.at(-1)!;
  const instructions = [
    "【长期记忆补记：这是系统指令，不是谁发来的消息】",
    `上面对话里 ${formatForModel(range.sourceStartAt, clock)} 到 ${formatForModel(range.sourceEndAt, clock)} 的 ${messages.length} 条消息（第一条 messageId ${first.messageId}，最后一条 ${last.messageId}）马上要被整理成摘要，以后你只能看到摘要。`,
    "现在只做一件事：按「长期记忆」一节的标准，看看这段对话里有没有还没记住、值得长期保留的内容，有就补记。",
    "- 只能调用 remember、recall；结束时调用 finish 或不调用工具。不要调用其他工具，不要回复任何人：这一步说的话不会发出去。",
    "- 已经记住的不重复记；已有的段落变了就用 replaces 取代它，不成立了就 forget。改之前先用 recall 打开那个主题，看清现在的正文和 ID。",
    "- 消息里值得留着的图片或文件，在正文里写明它的 asset:// 地址。",
    "- 要记的几段在同一步里一起调用；多数对话没有要补的，那就直接结束。",
    notes.length ? `现在已有的主题：\n${renderDirectory(notes, clock)}` : "现在还没有长期记忆。",
  ].join("\n");
  return { instructions, tools: [createRememberTool(deps), createRecallTool(deps)].map(reviewTool) };
}

function reviewTool(tool: AgentTool) {
  return {
    name: tool.name,
    execute: (input: unknown, signal: AbortSignal) => Promise.resolve(tool.execute(input as never, { abortSignal: signal } as never)),
  };
}
