import type { TurnResult } from "@yesimbot/agent-runtime";
import { REPLY_TRIGGER_DEFAULTS, type ReplyTriggerConfig, type ReplyTriggerKey } from "@yesimbot/contracts/reply-triggers";

import type { ChannelContext } from "../channels/index.js";
import type { MessageBatchInput } from "../message-batches/index.js";
import { mentionsBot, quotesBot } from "../messages/addressed.js";
import { CHANNEL_TYPE, isMessage, type Event, type Message } from "../messages/index.js";
import { partView } from "../messages/parts.js";
import type { Awaitable } from "../types.js";

export const defaultWillEngine: WillEngine = {
  decide: (input) => decideBy(REPLY_TRIGGER_DEFAULTS, input),
  debug: () => ({ engine: "default", config: { ...REPLY_TRIGGER_DEFAULTS } }),
};

export type WillReservationOutcome =
  | { readonly kind: "commit"; readonly turnId: string; readonly messageId: string }
  | {
      readonly kind: "release";
      readonly turnId?: string;
      readonly reason: "done-without-delivery" | "failed" | "aborted" | "consume-failed" | "start-failed" | "joined-active-turn" | "coalesced-pending-turn";
    };

export interface WillState {
  readonly activeTurnId: string | null;
}

export interface WillBatchDecision {
  readonly decision: "wait" | "trigger";
  readonly candidate?: {
    readonly inputId: string;
    readonly authorId: string;
    readonly score: number;
    readonly probability: number;
  };
  readonly reservationId?: string;
}

export interface WillEngine {
  decide(input: Message | Event, state: WillState): Awaitable<"wait" | "trigger">;
  decideBatch?(inputs: readonly MessageBatchInput[], state: WillState): Awaitable<WillBatchDecision>;
  settleReservation?(reservationId: string, outcome: WillReservationOutcome): Awaitable<void>;
  observe?(result: TurnResult): Awaitable<void>;
  debug?(): WillDebug | undefined;
}

export interface WillDebug {
  readonly engine: "default" | "routing" | "willingness";
  readonly config?: Record<string, unknown>;
  readonly score?: number;
  readonly probability?: number;
}

export interface WillPlugin {
  readonly priority: number;
  /** Whether this plugin decides when the bot replies in this conversation. */
  match(context: ChannelContext): boolean;
  setup(context: ChannelContext): Awaitable<WillEngine>;
}

/** The owner's rules on the platforms they are for; elsewhere the defaults. */
export function fixedReplyEngine(config: ReplyTriggerConfig): WillEngine {
  const rules = { ...REPLY_TRIGGER_DEFAULTS, ...config.rules };
  return {
    decide: (input) => decideBy(config.platforms.includes(input.data.platform) ? rules : REPLY_TRIGGER_DEFAULTS, input),
    debug: () => ({ engine: "routing", config: { ...rules } }),
  };
}

/**
 * A message of a kind with a rule of its own goes by that rule, any other by the ordinary-group one: a quote of someone
 * else is ordinary talk. What a quote holds never counts as an @ or a picture.
 */
function decideBy(rules: Readonly<Record<ReplyTriggerKey, boolean>>, input: Message | Event): "wait" | "trigger" {
  if (!isMessage(input)) return input.data.eventType === "notice.poke" && input.data.targetId === input.data.selfId && rules.poke ? "trigger" : "wait";
  if (input.data.channel.type === CHANNEL_TYPE.direct) return rules.direct ? "trigger" : "wait";
  const elements = input.data.parts.map(partView);
  const matches: boolean[] = [];
  if (mentionsBot(input)) matches.push(rules.mention);
  if (elements.some((e) => e.type === "at" && e.attrs.type === "all")) matches.push(rules.all);
  if (elements.some((e) => e.type === "at" && e.attrs.type === "here")) matches.push(rules.online);
  if (quotesBot(input)) matches.push(rules.quote);
  if (elements.some((e) => e.type === "img" || e.type === "image")) matches.push(rules.image);
  return (matches.length ? matches.some(Boolean) : rules.group) ? "trigger" : "wait";
}
