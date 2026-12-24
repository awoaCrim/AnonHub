import { createEventEntry, createInternalEvent, createMessageEntry, sanitizeAgentEntriesForPersistence } from "@yesimbot/agent-runtime";
import { textPart, type Part } from "@yesimbot/contracts/parts";
import { WEB_CHAT, webChatConversation } from "@yesimbot/contracts/platforms";
import { AppError, detectImageType, logger, newId, systemClock, type Clock } from "@yesimbot/foundation";

import type { ChatAccount } from "../accounts.js";
import type { Channel, Channels } from "../channels/index.js";
import { type ChannelContext, contextFromRecord } from "../channels/index.js";
import type { ChannelAllowRule } from "../config.js";
import { CHANNEL_TYPE, createEvent, createMessage, isMessageRecord, type EventRecord, type MessageRecord } from "../messages/index.js";
import type { ChannelResources, ResourceOpenResult } from "../resources/index.js";
import type { ChannelRuntime, PostOptions, Runtimes } from "../runtimes/index.js";
import { unfinishedInputs } from "../runtimes/recovery.js";
import type { RuntimeResult, TurnOutcome } from "../runtimes/types.js";
import { MESSENGER_ERRORS } from "./errors.js";

/** The private word's sender. It is not a chat member, so it never matches a tool rule's user. */
const OWNER_ID = "owner";

const log = logger("yesimbot.messenger");

/**
 * What became of a posted event: `closed` (the messenger was stopping, nothing ran), `wait` (stored
 * without a turn), `join` (added to the turn already running), or `run` with how that turn ended
 * (absent when the runtime does not report it).
 */
export type PostResult = { readonly kind: "closed" | "wait" | "join" } | { readonly kind: "run"; readonly outcome?: TurnOutcome };

/** What became of a private word: like {@link PostResult}, plus the stored message's ID. */
export type WhisperResult =
  | { readonly kind: "closed" }
  | { readonly kind: "wait" | "join"; readonly messageId: string }
  | { readonly kind: "run"; readonly messageId: string; readonly outcome?: TurnOutcome };

/** One input from a platform, before Core has admitted its conversation. */
export interface Inbound {
  /** The conversation it belongs to, as the platform side derived it. */
  readonly context: ChannelContext;
  /** The account that received it. */
  readonly selfId: string;
  /** For logs: the platform message or event ID. */
  readonly routeId: string;
  /** The record, made once the conversation is admitted; media are saved into `resources`. `null` drops the input. */
  translate(resources: ChannelResources): Promise<MessageRecord | EventRecord | null>;
}

export interface MessengerOptions {
  readonly allowedChannels: () => readonly ChannelAllowRule[] | undefined;
  readonly channels: Channels;
  readonly runtimes: Runtimes;
  /** The live account for a platform and account ID. */
  account(platform: string, selfId: string): ChatAccount | undefined;
  /** The account a shared conversation is assigned to; only that account takes its input. */
  assignee(context: ChannelContext): Promise<string | undefined>;
  readonly clock?: Clock;
}

/**
 * Admission and hand-off for every input and active post: reply scope, group assignment, the conversation's runtime.
 * It sees records only; the platform side (Koishi Sessions today, connectors later) makes them.
 */
export class Messenger {
  private readonly tasks = new Set<Promise<void>>();
  private readonly clock: Clock;
  private stopped = false;

  public constructor(private readonly options: MessengerOptions) {
    this.clock = options.clock ?? systemClock();
  }

  public get closed(): boolean {
    return this.stopped;
  }

  /**
   * Admits one input and starts or queues its turn, resolving once Core has kept it: a connector may hand over the
   * next input while the reply is still being written. `strict` rethrows a failure, so a durable inbox keeps the input.
   */
  public async accept(inbound: Inbound, strict = false): Promise<void> {
    await this.track(this.route(inbound, strict));
  }

  /** Resolves when the started turn has finished (not merely been accepted). */
  public async post(event: EventRecord, options?: PostOptions): Promise<void> {
    await this.postAndReport(event, options);
  }

  /** `post`, resolving with what became of the event and, for a started turn, how it ended. */
  public async postAndReport(event: EventRecord, options?: PostOptions): Promise<PostResult> {
    if (this.stopped) return { kind: "closed" };
    const result = await this.submit(event, options ?? { trigger: true, ifBusy: "defer" });
    if (result.kind !== "run") return { kind: result.kind };
    await this.track(result.done);
    const outcome = await result.outcome;
    return outcome ? { kind: "run", outcome } : { kind: "run" };
  }

  /**
   * Hands a conversation news it waits for, resolving once it is stored: from then on a restart does not lose it, and
   * its turn, after any running one, runs on. It fails when nothing was stored.
   */
  public async deliver(event: EventRecord): Promise<void> {
    if (this.stopped) throw new AppError(MESSENGER_ERRORS.messenger_closed, { effect: "none" });
    const result = await this.submit(event, { trigger: true, ifBusy: "defer", historyMode: "conversation", durable: true });
    if (result.kind === "run") void this.track(result.done.catch((cause: unknown) => log.warn("messenger.turn_failed", { cause })));
  }

  private async submit(event: EventRecord, options: PostOptions): Promise<RuntimeResult> {
    const context = contextFromRecord(event);
    // Active posts bypass the reply scope, but never reach a web target that is not one of the
    // account holder's web conversations (group, notification channel or another sender).
    if (event.platform === WEB_CHAT.platform && (!context || !matchesAllowedChannel(context, undefined)))
      throw new AppError(MESSENGER_ERRORS.web_chat_target_denied, { effect: "none" });
    const bot = this.requireAccount(event.platform, event.selfId);
    const channel = await this.options.channels.resolve(context!);
    const runtime = await this.options.runtimes.get(channel, bot);
    const result = await runtime.post(event, options);
    log.debug("messenger.post", {
      eventType: event.eventType,
      platform: event.platform,
      channelId: event.channel.id,
      result: result.kind,
      eventId: result.eventId,
    });
    return result;
  }

  /**
   * The account holder's private word to the bot in one conversation, from the WebUI. It is stored in that
   * conversation as a message marked `whisper` (nobody in the chat sees it, it stays in context) and always
   * starts a turn, after any running one. Resolves when that turn has ended. `files` are saved into that conversation
   * and come with the word as its pictures and files.
   */
  public async whisper(
    context: ChannelContext,
    text: string,
    options: { readonly at?: number; readonly files?: readonly ResourceOpenResult[] } = {},
  ): Promise<WhisperResult> {
    if (this.stopped) return { kind: "closed" };
    if (context.platform === WEB_CHAT.platform) throw new AppError(MESSENGER_ERRORS.whisper_target_denied, { effect: "none" });
    const body = text.trim();
    if (!body) throw new AppError(MESSENGER_ERRORS.whisper_empty, { effect: "none" });
    const bot = this.requireAccount(context.platform, context.selfId!);
    const channel = await this.options.channels.resolve(context);
    const runtime = await this.options.runtimes.get(channel, bot);
    const files: Part[] = [];
    for (const file of options.files ?? []) {
      const asset = await channel.resources.assets.put(file.bytes);
      const title = file.filename === undefined ? {} : { title: file.filename };
      files.push(detectImageType(file.bytes) ? { type: "image", asset, ...title } : { type: "file", asset, ...title });
    }
    const messageId = `whisper-${newId()}`;
    const record: MessageRecord = {
      platform: context.platform,
      selfId: context.selfId!,
      channel: { id: context.channelId, type: context.type === "direct" ? CHANNEL_TYPE.direct : CHANNEL_TYPE.text },
      user: { id: OWNER_ID, name: "主人" },
      timestamp: options.at ?? this.clock.now(),
      messageId,
      parts: [textPart(body), ...files],
      whisper: true,
    };
    const result = await runtime.post(record, { trigger: true, ifBusy: "defer", historyMode: "conversation" });
    log.debug("messenger.whisper", { platform: context.platform, channelId: context.channelId, result: result.kind });
    if (result.kind !== "run") return { kind: result.kind, messageId };
    await this.track(result.done);
    const outcome = await result.outcome;
    return outcome ? { kind: "run", messageId, outcome } : { kind: "run", messageId };
  }

  /**
   * Someone else's word in a conversation of the web chat that is a group, stored as a message of `user`; with `wake`
   * it starts a turn, after any running one. Resolves once it is stored.
   */
  public async hear(context: ChannelContext, word: Pick<MessageRecord, "messageId" | "user" | "timestamp" | "parts">, wake: boolean): Promise<void> {
    if (this.stopped) throw new AppError(MESSENGER_ERRORS.messenger_closed, { effect: "none" });
    if (context.platform !== WEB_CHAT.platform || !matchesAllowedChannel(context, undefined))
      throw new AppError(MESSENGER_ERRORS.web_chat_target_denied, { effect: "none" });
    const bot = this.requireAccount(context.platform, context.selfId!);
    const runtime = await this.options.runtimes.get(await this.options.channels.resolve(context), bot);
    const record: MessageRecord = {
      platform: context.platform,
      selfId: context.selfId!,
      channel: { id: context.channelId, type: CHANNEL_TYPE.direct },
      ...word,
    };
    const result = await runtime.post(record, { trigger: wake, ifBusy: "defer", historyMode: "conversation" });
    if (result.kind === "run") void this.track(result.done.catch((cause: unknown) => log.warn("messenger.turn_failed", { cause })));
  }

  /**
   * In each conversation of an account that is online, takes up the inputs the last process left without their turn
   * (`ChannelRuntime.recover`). Only conversations with such inputs get a runtime.
   */
  public async resume(account: ChatAccount): Promise<void> {
    for (const context of await this.options.channels.contexts()) {
      if (this.stopped) return;
      if (context.platform !== account.platform || !matchesAllowedChannel(context, this.options.allowedChannels())) continue;
      try {
        if (context.type === "direct" ? context.selfId !== account.selfId : (await this.options.assignee(context)) !== account.selfId) continue;
        const channel = await this.options.channels.resolve(context);
        const { unanswered, undecided } = unfinishedInputs(await channel.conversation.storage.read());
        if (unanswered.length || undecided.length) await this.options.runtimes.get(channel, account);
      } catch (cause) {
        log.warn("messenger.resume_failed", { platform: context.platform, channelId: context.channelId, cause });
      }
    }
  }

  public async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.options.runtimes.stop();
    await Promise.allSettled([...this.tasks]);
  }

  private async route(inbound: Inbound, strict: boolean): Promise<void> {
    const { context, routeId } = inbound;
    if (!matchesAllowedChannel(context, this.options.allowedChannels())) return;
    try {
      await this.options.channels.start();
      if (context.type !== "direct") {
        const assignee = await this.options.assignee(context);
        if (!assignee || assignee !== inbound.selfId) throw new AppError(MESSENGER_ERRORS.messenger_assignee_denied, { effect: "none" });
      }
      const channel = await this.options.channels.resolve(context);
      const record = await inbound.translate(channel.resources);
      if (!record) return;
      log.debug("messenger.route.record", {
        routeId,
        recordType: "messageId" in record ? "message" : "event",
        platform: record.platform,
        selfId: record.selfId,
        channelId: record.channel.id,
      });
      const runtime = await this.openRuntime(channel, record);
      const result = await runtime.handle(record);
      log.debug("messenger.route.result", { routeId, result: result.kind, eventId: result.eventId });
      // The turn runs on: a later input reaches the runtime meanwhile, which batches or interrupts. stop() waits for it.
      if (result.kind === "run") void this.track(result.done.catch((cause: unknown) => log.warn("messenger.turn_failed", { routeId, cause })));
    } catch (cause) {
      log.warn("messenger.route_failed", { platform: context.platform, cause });
      if (strict) throw cause;
    }
  }

  /**
   * The record's conversation runtime. When none can be made (a plugin's setup or the model fails, the account is gone),
   * the input is kept in the conversation as received and not yet decided, and the failure still propagates: the next
   * runtime made there takes it up as it does an input a restart cut off. No runtime of the conversation is alive then
   * (`Runtimes.get` stops the old one first), so nothing holds the conversation in memory meanwhile.
   */
  private async openRuntime(channel: Channel, record: MessageRecord | EventRecord): Promise<ChannelRuntime> {
    try {
      return await this.options.runtimes.get(channel, this.requireAccount(record.platform, record.selfId));
    } catch (cause) {
      const input = isMessageRecord(record) ? createMessage(record) : createEvent(record);
      await channel.conversation.storage.append(
        ...sanitizeAgentEntriesForPersistence([createMessageEntry(input)]),
        createEventEntry(createInternalEvent({ type: "input.received", inputId: input.id })),
      );
      log.warn("messenger.input_kept", { platform: record.platform, channelId: record.channel.id, inputId: input.id });
      throw cause;
    }
  }

  private requireAccount(platform: string, selfId: string): ChatAccount {
    const account = this.options.account(platform, selfId);
    if (!account) throw new AppError(MESSENGER_ERRORS.messenger_account_unavailable, { effect: "none", detail: `${platform}:${selfId}` });
    return account;
  }

  private async track(task: Promise<void>): Promise<void> {
    this.tasks.add(task);
    try {
      await task;
    } finally {
      this.tasks.delete(task);
    }
  }
}

export function matchesAllowedChannel(ctx: ChannelContext, rules: readonly ChannelAllowRule[] | undefined): boolean {
  // Web conversations are the account holder's private chats with this bot, nothing else.
  if (ctx.platform === WEB_CHAT.platform)
    return ctx.type === "direct" && ctx.selfId === WEB_CHAT.selfId && webChatConversation(ctx.userId) !== undefined && ctx.channelId === ctx.userId;
  return (
    rules?.some(
      (rule) =>
        (rule.platform === "*" || rule.platform === ctx.platform) &&
        (rule.channelId === "*" || rule.channelId === ctx.channelId) &&
        (rule.isDirect === undefined || rule.isDirect === (ctx.type === "direct")),
    ) ?? false
  );
}
