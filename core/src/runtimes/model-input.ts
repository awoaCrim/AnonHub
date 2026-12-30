import type { AgentEntry, AgentMessage, ModelMessageContext } from "@yesimbot/agent-runtime";
import type { ModelMessage } from "ai";

import { sendEndsTurn } from "../agents/reply-tools.js";
import { compactSourceTimestamp } from "../conversations/compact.js";
import type { ContextBlockDescriptor } from "../conversations/context-blocks.js";
import { addressesBot } from "../messages/addressed.js";
import {
  formatCurrentNote,
  formatInput,
  formatInputWithImages,
  isEvent,
  isMessage,
  type Event,
  type InputImageResolution,
  type Message,
  type QuotedHistory,
} from "../messages/index.js";
import type { SkillfulPlugin } from "../skills/index.js";

/** Finds the original record of a quoted message among history blocks: the block and the entry itself. */
export type QuotedMessageLocator = (match: (entry: AgentEntry) => boolean) => Promise<{ block: ContextBlockDescriptor; entry: AgentEntry } | undefined>;

export interface DirectImageInputOptions {
  readonly resolveImage: (assetId: string, signal?: AbortSignal) => Promise<InputImageResolution>;
}

/**
 * Finds the message a current input quotes in this conversation's own history: when it was seen and,
 * once summarized, the history block holding it, so an old message is not taken as new. Archived
 * sessions are reached through the history blocks; without them only the live history is searched.
 */
export async function findQuotedHistory(
  message: Message,
  context: Pick<ModelMessageContext, "history">,
  locate?: QuotedMessageLocator,
): Promise<QuotedHistory | undefined> {
  const quote = message.data.quote;
  if (!quote) return undefined;
  const same = (candidate: AgentMessage): candidate is Message =>
    candidate !== message &&
    isMessage(candidate) &&
    candidate.data.messageId === quote.messageId &&
    candidate.data.platform === message.data.platform &&
    candidate.data.channel.id === message.data.channel.id;
  if (locate) {
    try {
      const found = await locate((entry) => entry.type === "message" && same(entry.data));
      if (found?.entry.type === "message")
        return { timestamp: compactSourceTimestamp(found.entry), ...(found.block.kind === "raw" ? {} : { blockId: found.block.id }) };
    } catch {
      /* Fall back to the live history below. */
    }
  }
  const original = context.history.find(same);
  return original ? { timestamp: original.timestamp } : undefined;
}

export interface ModelInputOptions {
  readonly images?: DirectImageInputOptions;
  readonly quotedHistory?: (message: Message, context: ModelMessageContext) => Promise<QuotedHistory | undefined>;
}

/**
 * Messages and events as the model reads them. The current inputs are named in the closing part, where the request changes
 * every step anyway: marking the message itself rewrote it once the next turn began, and the provider's cache lost
 * everything from there on (production 2026-12-16). Current is what the turn took in last and whatever else in it was
 * meant for the bot and is not answered yet: a question stays one when 「。。。」 comes in behind it.
 */
export function createModelInputPlugin({ images, quotedHistory }: ModelInputOptions = {}): SkillfulPlugin {
  // One lookup per current input across the turn's steps, by its entry ID; it goes into the note, never the message.
  const quoted = new Map<string, Promise<QuotedHistory | undefined>>();
  return {
    name: "core.model-input",
    enforce: "pre",
    toModelMessages: async (message, context) => {
      if (!isMessage(message) && !isEvent(message)) return [];
      const isCurrent = currentInputs(context.activeInputs ?? context.current, context.live).some((current) => current.id === message.id);
      if (isCurrent && quotedHistory && isMessage(message) && message.data.quote && !quoted.has(message.id))
        quoted.set(
          message.id,
          quotedHistory(message, context).catch(() => undefined),
        );
      const isLive = images !== undefined && context.live?.some((live) => live.id === message.id) === true;
      if (images && (isCurrent || isLive)) return [await formatInputWithImages(message, (assetId) => images.resolveImage(assetId, context.signal))];
      return [formatInput(message)];
    },
    context: [
      {
        slot: "current",
        text: async ({ activeInputs = [], messages }) => {
          const inputs = currentInputs(activeInputs, messages);
          for (const id of quoted.keys()) if (!inputs.some((input) => input.id === id)) quoted.delete(id);
          return formatCurrentNote(await Promise.all(inputs.map(async (input) => ({ input, quoted: await quoted.get(input.id) }))));
        },
      },
    ],
  };
}

/** In the order they came. `turn`: every message of the turn so far; what came before the reply that would have ended it is answered. */
function currentInputs(active: readonly AgentMessage[], turn: readonly AgentMessage[] = []): (Message | Event)[] {
  const ids = new Set(active.map((input) => input.id));
  const earlier = turn.slice(lastWord(turn) + 1).filter((message) => !ids.has(message.id));
  return [...earlier, ...active].flatMap((input) => ((isMessage(input) || isEvent(input)) && (ids.has(input.id) || addressesBot(input)) ? [input] : []));
}

/** The last call that would have ended the turn had nothing joined it: a send said to be the last one, or `finish`; -1 without one. */
function lastWord(turn: readonly AgentMessage[]): number {
  const inputs = new Map<string, unknown>();
  let last = -1;
  for (const [index, message] of turn.entries()) {
    if (message.role === "assistant" && typeof message.content !== "string")
      for (const part of message.content) if (part.type === "tool-call") inputs.set(part.toolCallId, part.input);
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      const output = part.output.type === "json" ? part.output.value : undefined;
      if (part.toolName === "finish" || (part.toolName === "send_message" && sendEndsTurn(inputs.get(part.toolCallId), output))) last = index;
    }
  }
  return last;
}

export function mergeAdjacentUserMessages(messages: readonly ModelMessage[]): ModelMessage[] {
  const result: ModelMessage[] = [];
  for (const message of messages) {
    const previous = result.at(-1);
    if (previous?.role === "user" && message.role === "user") {
      result[result.length - 1] = mergeUserMessages(previous, message);
    } else {
      result.push(message);
    }
  }
  return result;
}

function mergeUserMessages(
  first: Extract<ModelMessage, { role: "user" }>,
  second: Extract<ModelMessage, { role: "user" }>,
): Extract<ModelMessage, { role: "user" }> {
  const providerOptions =
    first.providerOptions && second.providerOptions
      ? { ...first.providerOptions, ...second.providerOptions }
      : (first.providerOptions ?? second.providerOptions);
  return {
    ...first,
    content: mergeUserContent(first.content, second.content),
    ...(providerOptions === undefined ? {} : { providerOptions }),
  };
}

function mergeUserContent(first: Extract<ModelMessage, { role: "user" }>["content"], second: Extract<ModelMessage, { role: "user" }>["content"]) {
  if (typeof first === "string" && typeof second === "string") return `${first}\n${second}`;
  const firstParts = typeof first === "string" ? [{ type: "text" as const, text: first }] : [...first];
  const secondParts = typeof second === "string" ? [{ type: "text" as const, text: second }] : [...second];
  return [...firstParts, { type: "text" as const, text: "\n" }, ...secondParts];
}
