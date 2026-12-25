import type { AgentTool, AgentToolExecuteContext } from "@yesimbot/agent-runtime";
import type { Clock } from "@yesimbot/foundation";
import { z } from "zod/v4";

import type { ChatAccount } from "../accounts.js";
import type { PacingConfig } from "../config.js";
import type { ReplyJournalWriter } from "../conversations/reply-journal.js";
import type { ChannelResources } from "../resources/index.js";
import {
  ReplyCoordinator,
  replyPreflightFailure,
  type ReplyDeliveryNotice,
  type ReplyPart,
  type ReplySendFailureNotice,
  type ReplyStickerProvider,
  REPLY_MAX_UNITS,
} from "./reply.js";

export interface ReplyToolsOptions {
  /** Pacing and receipt times; the system clock when absent. */
  readonly clock?: Clock;
  readonly bot: ChatAccount;
  readonly channelId: string;
  readonly resources: ChannelResources;
  readonly pacing: PacingConfig;
  readonly journal: ReplyJournalWriter;
  readonly innerThought: boolean;
  readonly sticker?: ReplyStickerProvider;
  readonly onDelivered?: (notice: ReplyDeliveryNotice) => void;
  readonly onFailed?: (notice: ReplySendFailureNotice) => void;
  readonly onWarn?: (reason: string, detail: Record<string, unknown>) => void;
  readonly stillAllowed?: () => boolean;
}

export interface ReplyToolSet {
  readonly tools: AgentTool[];
  readonly coordinator: ReplyCoordinator;
  readonly invalidate: () => void;
  readonly finishTurn: (turnId: string) => Promise<void>;
  setTurnAllowed: (check: (turnId: string) => boolean) => void;
}

/**
 * One authored sender per runtime. The main model decides the complete ordered reply and submits it
 * as `parts`; Core owns preflight, delivery proof, FIFO and platform transport.
 */
export function createReplyTools(options: ReplyToolsOptions): ReplyToolSet {
  const coordinator = new ReplyCoordinator(options);
  let turnAllowed: (turnId: string) => boolean = () => true;
  let retired = false;
  const finishedTurns = new Set<string>();
  const allowed = (turnId: string): boolean => {
    try {
      return !retired && !finishedTurns.has(turnId) && turnAllowed(turnId) && (options.stillAllowed?.() ?? true);
    } catch {
      return false;
    }
  };
  const tools = [authoredSendTool(options, coordinator, allowed)];
  return {
    tools,
    coordinator,
    invalidate: () => {
      retired = true;
      coordinator.close();
    },
    finishTurn: async (turnId) => {
      finishedTurns.add(turnId);
      if (finishedTurns.size > 64) finishedTurns.delete(finishedTurns.values().next().value!);
      coordinator.abortTurn(turnId);
      await coordinator.settle();
    },
    setTurnAllowed: (check) => {
      turnAllowed = check;
    },
  };
}

/** How a send ends the turn, for both senders. */
export const SEND_DONE_RULE =
  "done 填发完之后本轮还有没有事：要做的都做完了填 true，发送成功就结束本轮，不用再调用 finish；后面还要继续查或做（比如先应一声再干活），或要看到发送结果再决定下一步，填 false。没有全部发出时本轮不会结束，你会看到原因。";

/** `done` of a send. */
export const sendDone = z.boolean().describe("true：发送成功就结束本轮；false：发完还要继续做事");

/** A send ends the turn when the model said so and everything went out; otherwise it sees the result and goes on. */
export function sendEndsTurn(input: unknown, output: unknown): boolean {
  return record(input)?.done === true && record(output)?.ok === true;
}

export function authoredDescription(stickerAvailable: boolean): string {
  return `用 parts 提交本次完整的有序回复；普通文本输出不会发送。每个 {kind:"text",text:"..."} 发成一条消息。默认一条说完整；确有两个独立的话题或动作时才分成不同 parts。不按字数、句号或空行机械拆分；完整代码、命令与精确引用不拆散。
消息正文使用普通文本，不使用 Markdown 格式。
${stickerAvailable ? '合适的时候可以用表情单元发一张表情包：{kind:"sticker",sticker_id:"..."}，sticker_id 填 sticker_search 返回的精确 ID；每轮最多一张。一张表情包本身就能当一条回复，只发表情包时 parts 只放这一个单元：[{"kind":"sticker","sticker_id":"..."}]，不必配文字。同一张在本会话最近 10 次表情包发送内不能再发。不要用 <sticker/> 或 artifact://sticker/ 链接替代。' : "当前没有表情发送能力，只提交文字。"}
parts 顺序就是发送顺序；同次调用会发完全部单元。channel 留空发当前频道。mode=element（默认）解析 <at>/<quote>/<img>/<file>，资源用真实 URI，<text>...</text> 是逐字块；普通尖括号需转义。mode=raw 原样发送纯文本。${SEND_DONE_RULE}
发送遇错立即停止，已发送前缀不会重发；不要通过另一个工具或后续调用重发同一份回复。`;
}

function authoredSendTool(options: ReplyToolsOptions, coordinator: ReplyCoordinator, allowed: (turnId: string) => boolean): AgentTool {
  return {
    name: "send_message",
    terminal: sendEndsTurn,
    description: authoredDescription(options.sticker !== undefined),
    inputSchema: sendSchema(options.innerThought),
    execute: async (input, execution) => {
      const value = record(input);
      if (!value || !keysOnly(value, ["parts", "done", "channel", "mode", ...(options.innerThought ? ["inner_thought"] : [])]) || !validControls(value))
        return replyPreflightFailure("InvalidInput", "只能提交完整 parts 和有效的发送控制").output;
      return (
        await coordinator.deliver({
          parts: value.parts,
          ...executionInput(execution, allowed),
          channel: value.channel as string | undefined,
          mode: value.mode,
          // The turn may go on after any send (another call beside it, a message that joined); historical ledger flags remain authoritative.
          keepGoing: true,
        })
      ).output;
    },
  };
}

function executionInput(execution: AgentToolExecuteContext, allowed: (turnId: string) => boolean) {
  return {
    turnId: execution.turnId,
    toolCallId: execution.toolCallId,
    messages: execution.messages,
    signal: execution.abortSignal,
    allowed: allowed(execution.turnId),
    stillAllowed: () => allowed(execution.turnId),
  };
}

function validControls(value: Record<string, unknown>): boolean {
  return (
    typeof value.done === "boolean" &&
    (value.channel === undefined || (typeof value.channel === "string" && !!value.channel.trim())) &&
    (value.mode === undefined || value.mode === "raw" || value.mode === "element") &&
    (value.inner_thought === undefined || typeof value.inner_thought === "string")
  );
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function keysOnly(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function sendSchema(innerThought: boolean) {
  const send = z.strictObject({
    parts: z
      .array(
        z.discriminatedUnion("kind", [
          z.strictObject({ kind: z.literal("text"), text: z.string().min(1) }),
          z.strictObject({ kind: z.literal("sticker"), sticker_id: z.string().min(1) }),
        ]),
      )
      .min(1)
      .max(REPLY_MAX_UNITS),
    done: sendDone,
    channel: z.string().min(1).optional(),
    mode: z.enum(["element", "raw"]).optional(),
  });
  return innerThought ? send.extend({ inner_thought: z.string().describe("私有行为判断，不是角色台词，不会发送").optional() }) : send;
}

export type { ReplyPart };
