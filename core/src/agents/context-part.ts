import type { AgentMessage } from "@yesimbot/agent-runtime";

/** Where a prompt section comes from, and so where it is changed. */
export type PromptSegmentSource = "fixed" | "card" | "toggle" | "plugin" | "auto";

/**
 * What the request holds besides the system prompt and the dialogue, in the order the model reads it: `opening` parts
 * stand before the dialogue and are written once a turn, so a turn's steps share the provider's cache; `closing` parts
 * follow it, together in one message, and are written at each step.
 */
export const CONTEXT_SLOTS = {
  memory: { title: "长期记忆", source: "auto", place: "opening" },
  pinned: { title: "钉住的清单", source: "auto", place: "closing" },
  current: { title: "当前消息", source: "auto", place: "closing" },
  "long-turn": { title: "长任务提醒", source: "auto", place: "closing" },
  "post-history": { title: "角色卡历史后指令", source: "card", place: "closing" },
} as const satisfies Record<string, { title: string; source: PromptSegmentSource; place: "opening" | "closing" }>;

export type ContextSlot = keyof typeof CONTEXT_SLOTS;

/** The step a part is written for. */
export interface ContextStep {
  readonly turnId: string;
  readonly messages?: readonly AgentMessage[];
  readonly activeInputs?: readonly AgentMessage[];
}

/** One slot's text; a plugin says what goes there, and the conversation's `ContextAssembler` puts it in its place. */
export interface ContextPart {
  readonly slot: ContextSlot;
  /** Nothing to say: an empty string or undefined. */
  text(step: ContextStep): string | undefined | Promise<string | undefined>;
}
