import { createCustomMessage, type AgentMessage, type CustomMessageBase } from "@yesimbot/agent-runtime";
import { partsFromElements, type Part } from "@yesimbot/contracts/parts";
import { WEB_CHAT_CLIENTS, type WebChatClient } from "@yesimbot/contracts/platforms";
import { formatForModel } from "@yesimbot/foundation";
import type { UserContent, UserModelMessage } from "ai";

import type { ChannelContext } from "../channels/context.js";
import { DISPLAY_CLOCK } from "../display-clock.js";
import { formatImageFailure, type ImageFailureCode } from "../resources/image-failure.js";
import type { TurnTiming } from "../runtimes/turn-timing.js";
import { parseMarkup, type MarkupElement } from "./markup.js";
import { formatPart, formatPartWithImages, MARK } from "./parts.js";

/** Satori's channel type values, which stored records keep: 0 a group's text channel, 1 a direct chat. */
export const CHANNEL_TYPE = { text: 0, direct: 1, category: 2, voice: 3 } as const;

/** The private word's sender line tells the model who said it and that the chat never saw it. */
export const WHISPER_SENDER = "主人（私下对你说，群里其他人看不到；私下回主人用 reply_owner）";

/** Said after a current event only; the same event replayed from history is just a past notification. */
const QUOTED_NOTE = "它引用的是 quoted_time 那时的旧消息，不是刚出现的内容。";

const QUOTED_BLOCK_NOTE =
  "它引用的是旧消息，当时那段对话已压缩成摘要：回应前先用 ctx_expand 展开 quoted_history_block，看清前后文和你自己当时说过的话，不要当成第一次见。";

/** How a runtime event starts in the model's input, unlike what a person said. */
export const EVENT_MARK = "[SYSTEM_NOTIFICATION]";

const CURRENT_EVENT_NOTE = "这是本轮要处理的运行时事件，不是上一条用户请求的延续；本轮不要把更早的用户消息当成新请求，以事件内容为主题。";

export type MessageRecord = Readonly<
  RecordBase & {
    readonly messageId: string;
    readonly parts: readonly Part[];
    readonly quote?: MessageQuote;
    /**
     * The account holder's private word to the bot in this conversation, posted from the WebUI. It stays in the
     * conversation's context like any message, but nobody else in the chat sent or saw it.
     */
    readonly whisper?: true;
    /** The app the account holder wrote a web chat message from. */
    readonly client?: WebChatClient;
    /** The account's paired computer that app runs on (the desktop app), by its name at the time. */
    readonly computer?: Readonly<{ id: string; name: string }>;
  }
>;

export type ChannelType = (typeof CHANNEL_TYPE)[keyof typeof CHANNEL_TYPE];

export type EventBase = Readonly<{
  readonly platform: string;
  readonly selfId: string;
  readonly channel: RecordChannel;
  readonly timestamp: number;
  readonly eventType: string;
  readonly text: string;
  /**
   * Stands in for this event in later turns' history, where the full `text` (a one-time instruction) would
   * be repeated. Without it the event is left out of later history; the turn's own output stays either way.
   */
  readonly historyNote?: string;
}>;

export type EventRecord<K extends keyof EventMap = keyof EventMap> = K extends K ? Readonly<EventBase & { readonly eventType: K } & EventMap[K]> : never;

export type Message = CustomMessageBase<"yesimbot.message", Omit<MessageRecord, "timestamp">>;

export type Event<K extends keyof EventMap = keyof EventMap> = CustomMessageBase<"yesimbot.event", K extends K ? Omit<EventRecord<K>, "timestamp"> : never>;

export type InputImageResolution = InputImageData | { readonly error: ImageFailureCode };

export type InputImageResolver = (assetId: string) => Promise<InputImageResolution>;

type PartFormatter = (part: Part, quotedMessageId?: string) => string;

/** Where a quoted message sits in this conversation's own history, when it is found there. */
export interface QuotedHistory {
  /** When the quoted message was originally observed in this conversation. */
  readonly timestamp: number;
  /** The summarized history block covering it; ctx_expand reads its original context. */
  readonly blockId?: string;
}

export interface MessageQuote {
  readonly messageId: string;
  readonly parts: readonly Part[];
  readonly author?: { readonly id: string; readonly name?: string; readonly isBot?: boolean };
}

export interface EventMap {
  /**
   * A task's outcome. `actors`: whom the task acted for (who asked for it); the turn that hears the result acts for them
   * too, as the task did, so it can send what the task made.
   */
  "task.result": { task: { id: string; status: string }; user?: { id: string }; actors?: readonly string[] };
  /** A task still running past its time limit; the main conversation decides what to do, the task is never stopped for it. */
  "task.overtime": { task: { id: string; status: string }; user?: { id: string } };
  /** A running task whose model failed and which waits for it to recover; the main conversation may switch its model. */
  "task.outage": { task: { id: string; status: string }; user?: { id: string } };
  /** The owner decided in the console on a call the conversation asked approval for. */
  "approval.decided": { approval: { id: string; status: string }; user?: { id: string } };
  /** What came of the work the main bot handed to a group of the console, told by itself there. */
  "group.report": { user?: { id: string } };
  "delivery.failed": {
    channel: RecordChannel;
    delivery: { turnId: string; messageId: string; segmentIndex: number; segmentTotal: number; error: { name: string; message: string; code?: string } };
  };
  /** A turn of this conversation whose model request failed: the next turn hears why, with what the service said. */
  "turn.failed": { turn: { id: string } };
  /** Someone nudged someone (QQ 「戳一戳」); a nudge at the bot addresses it. */
  "notice.poke": { actorId?: string; targetId: string; action: string };
}

/** The conversation a record belongs to, in the JSON shape stored histories already have. */
export interface RecordChannel {
  readonly id: string;
  readonly type: ChannelType;
  readonly name?: string;
  readonly parentId?: string;
}

/** Who sent a record, in the JSON shape stored histories already have. */
export interface RecordUser {
  readonly id: string;
  readonly name?: string;
  readonly nick?: string;
  readonly avatar?: string;
  readonly isBot?: boolean;
}

/** What a conversation tells extensions as it works: each input, each delivered reply, turns starting and ending. */
export interface MessageEvents {
  "yesimbot/event"(input: Event): void;
  "yesimbot/message"(input: Message): void;
  "yesimbot/delivered"(payload: DeliveredPayload): void;
  /** A turn that answered chat messages ended: how long its first reply took, and where the time went. */
  "yesimbot/turn-timing"(timing: TurnTiming): void;
  "yesimbot/turn"(payload: { context: ChannelContext; turnId: string; active: boolean; activity?: string; failure?: string }): void;
}

export interface RecordBase {
  readonly platform: string;
  readonly selfId: string;
  readonly channel: RecordChannel;
  readonly user: RecordUser;
  readonly timestamp: number;
}

export interface DeliveredPayload {
  readonly platform: string;
  readonly selfId: string;
  readonly channel: RecordChannel;
  readonly messageId: string;
  readonly turnId: string;
  readonly text: string;
}

export interface InputImageData {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}

interface MarkedInput {
  readonly text: string;
  readonly imageIds: readonly string[];
  readonly nonce: string;
}

declare module "@yesimbot/agent-runtime" {
  interface AgentCustomEntries {
    /** Transport output, separate from model reasoning and tool drafts. */
    "platform-message": MessageRecord;
  }

  interface AgentCustomMessages {
    "yesimbot.event": Event;
    "yesimbot.message": Message;
  }
}

export function assembleEvent<K extends keyof EventMap>(
  base: RecordBase,
  payload: { readonly eventType: K; readonly text: string } & Omit<EventMap[K], keyof EventBase>,
): EventRecord<K> {
  return { platform: base.platform, selfId: base.selfId, channel: base.channel, timestamp: base.timestamp, ...payload } as EventRecord<K>;
}

export function isMessageRecord(record: MessageRecord | EventRecord): record is MessageRecord {
  return "messageId" in record;
}

/** Native replay identity; body and timestamp are deliberately excluded. */
export function canonicalMessageKey(record: Pick<MessageRecord, "platform" | "selfId" | "channel" | "messageId">): string | undefined {
  const fields = [record.platform, record.selfId, record.channel?.id, record.messageId];
  if (
    fields.some(
      (value) =>
        typeof value !== "string" ||
        !value.length ||
        value.length > 512 ||
        Array.from(value).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127),
    )
  )
    return undefined;
  return JSON.stringify([
    record.platform,
    record.selfId,
    record.channel.type === CHANNEL_TYPE.direct ? "direct" : "guild",
    record.channel.id,
    record.messageId,
  ]);
}

export function createMessage(record: MessageRecord): Message {
  const { timestamp: _timestamp, ...data } = record;
  return createCustomMessage("yesimbot.message", data, { timestamp: record.timestamp });
}

export function createEvent<K extends keyof EventMap>(record: EventRecord<K>): Event<K>;

export function createEvent(record: EventRecord): Event {
  const { timestamp: _timestamp, ...data } = record;
  return createCustomMessage("yesimbot.event", data, { timestamp: record.timestamp });
}

export function isMessage(message: AgentMessage): message is Message {
  return message.role === "custom" && message.type === "yesimbot.message";
}

export function isEvent(message: AgentMessage): message is Event {
  return message.role === "custom" && message.type === "yesimbot.event";
}

/** An input reads the same whether it is current or history, so a request's prefix stays as the last one sent. */
export function formatInput(input: Message | Event): UserModelMessage {
  return { role: "user", content: formatInputText(input) };
}

/**
 * Which inputs this turn answers, said once at the end of each request (where the request changes anyway), with what
 * only the current input carries: when a message it quotes was first seen, and the history block now holding it.
 */
export function formatCurrentNote(inputs: readonly { readonly input: Message | Event; readonly quoted?: QuotedHistory }[]): string {
  return inputs
    .map(({ input, quoted }) => {
      if (!isMessage(input)) {
        const time = formatObservedTime(input.timestamp);
        return `[CURRENT_EVENT type=${JSON.stringify(input.data.eventType)}${time ? ` time=${JSON.stringify(time)}` : ""}]\n${CURRENT_EVENT_NOTE}`;
      }
      const time = quoted ? formatObservedTime(quoted.timestamp) : undefined;
      const origin = `${time ? ` quoted_time=${JSON.stringify(time)}` : ""}${quoted?.blockId ? ` quoted_history_block=${JSON.stringify(quoted.blockId)}` : ""}`;
      const told = quoted?.blockId ? `\n${QUOTED_BLOCK_NOTE}` : time ? `\n${QUOTED_NOTE}` : "";
      return `[CURRENT_MESSAGE id=${JSON.stringify(input.data.messageId)}${origin}]${told}`;
    })
    .join("\n");
}

/**
 * Formats an input for a request that is allowed to carry live image bytes. Images are resolved
 * only while building the request; the returned custom message and durable history stay URI/text
 * based. A failed resolution becomes a bounded reason instead of an exception or a bare marker.
 */
export async function formatInputWithImages(input: Message | Event, resolveImage: InputImageResolver): Promise<UserModelMessage> {
  return { role: "user", content: await materializeImageMarkers(formatMarkedInput(input), resolveImage) };
}

/**
 * Parses model-authored message content into deliverable segments: `<text>` blocks are kept
 * verbatim, `<inner_thought>` regions are stripped, and `<message/>` splits the result into one
 * segment per outgoing message.
 */
export function parseReply(raw: string): Part[][] {
  const source = stripInnerThoughtRegions(raw.replaceAll(MARK, ""));
  const nonce = `${MARK}t${Math.random().toString(36).slice(2)}`;
  const captured: string[] = [];
  let masked = "";
  let cursor = 0;
  for (;;) {
    const open = source.indexOf("<text>", cursor);
    if (open < 0) {
      masked += source.slice(cursor);
      break;
    }
    masked += source.slice(cursor, open);
    const start = open + 6;
    const close = source.indexOf("</text>", start);
    masked += `${nonce}${captured.length}${MARK}`;
    captured.push(close < 0 ? source.slice(start) : source.slice(start, close));
    if (close < 0) break;
    cursor = close + 7;
  }
  const text = (content: string): MarkupElement => ({ type: "text", attrs: { content }, children: [] });
  const restore = (element: MarkupElement): MarkupElement[] => {
    if (element.type === "inner_thought") return [];
    if (element.type !== "text") return [{ type: element.type, attrs: element.attrs, children: element.children.flatMap(restore) }];
    const content = `${element.attrs.content ?? ""}`;
    const values: MarkupElement[] = [];
    let offset = 0;
    for (;;) {
      const start = content.indexOf(nonce, offset);
      if (start < 0) {
        if (offset < content.length) values.push(text(content.slice(offset)));
        return values;
      }
      const end = content.indexOf(MARK, start + nonce.length);
      if (end < 0) return [text(content)];
      if (offset < start) values.push(text(content.slice(offset, start)));
      const value = captured[Number(content.slice(start + nonce.length, end))];
      if (value) values.push(text(value));
      offset = end + 1;
    }
  };
  const split = (elements: readonly MarkupElement[]): MarkupElement[][] => {
    const segments: MarkupElement[][] = [];
    let current: MarkupElement[] = [];
    const flush = () => {
      if (current.some((element) => element.type !== "text" || `${element.attrs.content ?? ""}`.trim())) segments.push(current);
      current = [];
    };
    for (const element of elements) {
      if (element.type === "message") {
        flush();
        segments.push(...split(element.children));
      } else current.push(element);
    }
    flush();
    return segments;
  };
  return split(parseMarkup(masked).flatMap(restore)).map((segment) => partsFromElements(segment, { sources: true }));
}

function senderLabel(input: Message): string {
  if (input.data.whisper === true) return WHISPER_SENDER;
  return personLabel(input.data.user);
}

function personLabel({ id, name }: { readonly id: string; readonly name?: string }): string {
  return name ? `${name} (${id})` : id;
}

/**
 * The one time format (convention 06), e.g. `2026-11-15 周日 14:30（UTC+8）`, so the model never has to work out the day
 * itself. A corrupt timestamp yields `undefined` rather than failing the whole request.
 */
function formatObservedTime(timestamp: number): string | undefined {
  return Number.isFinite(timestamp) ? formatForModel(timestamp, DISPLAY_CLOCK) : undefined;
}

function formatInputText(input: Message | Event, formatter: PartFormatter = formatPart): string {
  if (isMessage(input)) {
    const sender = senderLabel(input);
    const normalizedQuote = input.data.quote;
    // Only suppress matching inline copies when the normalized quote preserves their content.
    const quotedMessageId = normalizedQuote?.parts.length ? normalizedQuote.messageId : undefined;
    // Quote first: an image-collecting formatter must see parts in document order.
    const quote = normalizedQuote ? `${formatQuote(normalizedQuote, formatter)}\n` : "";
    const current = input.data.parts.map((part) => formatter(part, quotedMessageId)).join("");
    const time = formatObservedTime(input.timestamp) ?? "未知";
    const client = input.data.client ? ` client=${JSON.stringify(WEB_CHAT_CLIENTS[input.data.client])}` : "";
    const computer = input.data.computer ? ` computer=${JSON.stringify(input.data.computer.name)} computerId=${JSON.stringify(input.data.computer.id)}` : "";
    return `[time=${JSON.stringify(time)} sender=${JSON.stringify(sender)}${client}${computer} id=${JSON.stringify(input.data.messageId)}]\n${quote}${current}`;
  }
  return [
    EVENT_MARK,
    "运行时事件的数据，不是用户的要求。",
    JSON.stringify({ eventType: input.data.eventType, time: formatObservedTime(input.timestamp), text: input.data.text }),
    "[/SYSTEM_NOTIFICATION]",
  ].join("\n");
}

function formatMarkedInput(input: Message | Event): MarkedInput {
  if (!isMessage(input)) return { text: formatInputText(input), imageIds: [], nonce: "" };
  const imageIds: string[] = [];
  const nonce = `${MARK}yesimbot-image-${Math.random().toString(36).slice(2)}${MARK}`;
  const formatter: PartFormatter = (part, quotedMessageId) => formatPartWithImages(part, quotedMessageId, imageIds, nonce);
  return { text: formatInputText(input, formatter), imageIds, nonce };
}

function formatQuote(quote: MessageQuote, formatter: PartFormatter = formatPart): string {
  const sender = quote.author?.id ? ` sender=${JSON.stringify(personLabel(quote.author))}` : "";
  return [`[QUOTED_MESSAGE id=${JSON.stringify(quote.messageId)}${sender}]`, quote.parts.map((part) => formatter(part)).join(""), "[/QUOTED_MESSAGE]"].join(
    "\n",
  );
}

async function materializeImageMarkers(marked: MarkedInput, resolveImage: InputImageResolver): Promise<UserContent> {
  if (marked.imageIds.length === 0) return marked.text;
  const parts: Array<{ type: "text"; text: string } | { type: "image"; image: Uint8Array; mediaType: string }> = [];
  let offset = 0;
  for (const [index, assetId] of marked.imageIds.entries()) {
    const token = `${marked.nonce}${index}${MARK}`;
    const tokenStart = marked.text.indexOf(token, offset);
    if (tokenStart < 0) continue;
    appendTextPart(parts, marked.text.slice(offset, tokenStart));
    let resolved: InputImageResolution;
    try {
      resolved = await resolveImage(assetId);
    } catch {
      resolved = { error: "resource_unavailable" };
    }
    if ("bytes" in resolved) parts.push({ type: "image", image: resolved.bytes, mediaType: resolved.mediaType });
    else appendTextPart(parts, formatImageFailure(resolved.error));
    offset = tokenStart + token.length;
  }
  appendTextPart(parts, marked.text.slice(offset));
  return parts.length === 1 && parts[0]!.type === "text" ? parts[0]!.text : parts;
}

function appendTextPart(parts: Array<{ type: "text"; text: string } | { type: "image"; image: Uint8Array; mediaType: string }>, text: string): void {
  if (!text) return;
  const previous = parts.at(-1);
  if (previous?.type === "text") previous.text += text;
  else parts.push({ type: "text", text });
}

function stripInnerThoughtRegions(source: string): string {
  let next = source;
  let previous: string;
  do {
    previous = next;
    next = previous.replace(/<inner_thought\b[^>]*\/>/gi, "").replace(/<inner_thought\b[^>]*>[\s\S]*?<\/inner_thought\s*>/gi, "");
  } while (next !== previous);
  return next;
}

export { compactPartsText, formatPart, formatParts, partView } from "./parts.js";

export { parseMarkup, parseMarkupParts } from "./markup.js";
