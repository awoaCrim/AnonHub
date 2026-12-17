import type { AgentEntry, AgentMessage, AgentPlugin, ModelMessageContext } from "@yesimbot/agent-runtime";
import type { ModelMessage } from "ai";

import { compactSourceTimestamp } from "../conversations/compact.js";
import type { ContextBlockDescriptor } from "../conversations/context-blocks.js";
import {
  formatCurrentNote,
  formatInput,
  formatInputWithImages,
  isEvent,
  isMessage,
  type InputImageResolution,
  type Message,
  type QuotedHistory,
} from "../messages/index.js";
import type { HistoryProjectionMode } from "../models/index.js";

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

export function createModelInputPlugin(
  mode: HistoryProjectionMode = "default",
  deferMerge = false,
  directImageInput?: DirectImageInputOptions,
  quotedHistory?: (message: Message, context: ModelMessageContext) => Promise<QuotedHistory | undefined>,
): AgentPlugin {
  // One lookup per current input across the turn's steps, by its entry ID; it goes into the note, never the message.
  const quoted = new Map<string, Promise<QuotedHistory | undefined>>();
  const notes = new WeakSet<ModelMessage>();
  return {
    name: "core.model-input",
    enforce: "pre",
    toModelMessages: async (message, context) => {
      if (!isMessage(message) && !isEvent(message)) return [];
      const isCurrent = (context.activeInputs ?? context.current).some((current) => current.id === message.id);
      if (isCurrent && quotedHistory && isMessage(message) && message.data.quote && !quoted.has(message.id))
        quoted.set(
          message.id,
          quotedHistory(message, context).catch(() => undefined),
        );
      const isLive = directImageInput !== undefined && context.live?.some((live) => live.id === message.id) === true;
      if (directImageInput && (isCurrent || isLive))
        return [await formatInputWithImages(message, (assetId) => directImageInput.resolveImage(assetId, context.signal))];
      return [formatInput(message)];
    },
    // The current input is named at the end, where the request changes every step anyway: marking the message itself
    // rewrote it once the next turn began, and the provider's cache lost everything from there on (production 2026-12-16).
    prepareStep: async (messages, context) => {
      const inputs = (context.activeInputs ?? []).flatMap((input) => (isMessage(input) || isEvent(input) ? [input] : []));
      for (const id of quoted.keys()) if (!inputs.some((input) => input.id === id)) quoted.delete(id);
      const retained = messages.filter((message) => !notes.has(message));
      const text = formatCurrentNote(await Promise.all(inputs.map(async (input) => ({ input, quoted: await quoted.get(input.id) }))));
      let result: ModelMessage[] = retained;
      if (text) {
        const note: ModelMessage = { role: "user", content: text };
        notes.add(note);
        context.projection?.register(note, { kind: "mandatory", sourceEntryIds: [] });
        result = [...retained, note];
      }
      return mode === "gemini-native" && !deferMerge ? mergeAdjacentUserMessages(result) : result;
    },
  };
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
