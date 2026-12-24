import type { AgentEntry } from "@yesimbot/agent-runtime";

import { REPLY_DELIVERY_PROOF_TYPE } from "../conversations/reply-receipt.js";

type MessageEntry = AgentEntry<"message">;

/** What a stop of the process left undone in one conversation, in the order the inputs arrived. */
export interface UnfinishedInputs {
  /** Inputs a turn was to answer that never ended and never began a reply. */
  readonly unanswered: readonly MessageEntry[];
  /** Inputs that arrived and were never decided on (held by the message batch, or Will was still deciding). */
  readonly undecided: readonly MessageEntry[];
  /** One of the unanswered belongs to the conversation, so their turn reads its history. */
  readonly conversation: boolean;
}

/**
 * Reads the conversation's journal: `input.received`, `will.decision`, `turn.admitted`, `turn.settled` and the
 * reply-delivery proofs. A turn that began a reply counts as ended, so a restart never sends one twice.
 */
export function unfinishedInputs(entries: readonly AgentEntry[]): UnfinishedInputs {
  const inputs = new Map<string, MessageEntry>();
  const received: string[] = [];
  const conversation = new Set<string>();
  const decided = new Map<string, "wait" | "trigger">();
  const turnOf = new Map<string, string>();
  const ended = new Set<string>();
  for (const entry of entries) {
    if (entry.type === "message") {
      const data = entry.data as { role?: string; type?: string; id?: string; data?: { turnId?: unknown } };
      if (data.role !== "custom") continue;
      if ((data.type === "yesimbot.message" || data.type === "yesimbot.event") && data.id) inputs.set(data.id, entry);
      else if (data.type === REPLY_DELIVERY_PROOF_TYPE && typeof data.data?.turnId === "string") ended.add(data.data.turnId);
      continue;
    }
    if (entry.type !== "event") continue;
    const event = entry.data;
    if (event.type === "input.received") {
      received.push(event.inputId);
      if (event.conversation) conversation.add(event.inputId);
    }
    // A decision written before the journal existed (2026-12-21) names no inputs; its inputs have no `input.received` either.
    else if (event.type === "will.decision") for (const id of Array.isArray(event.inputIds) ? event.inputIds : []) decided.set(id, event.decision);
    else if (event.type === "turn.admitted") for (const id of event.inputIds) turnOf.set(id, event.turnId);
    else if (event.type === "turn.settled") ended.add(event.turnId);
  }
  const unanswered: MessageEntry[] = [];
  const undecided: MessageEntry[] = [];
  let inConversation = false;
  for (const id of new Set(received)) {
    const input = inputs.get(id);
    if (!input) continue;
    const turn = turnOf.get(id);
    if (turn === undefined ? decided.get(id) === "trigger" : !ended.has(turn)) {
      unanswered.push(input);
      inConversation ||= conversation.has(id);
    } else if (turn === undefined && !decided.has(id)) undecided.push(input);
  }
  return { unanswered, undecided, conversation: inConversation };
}
