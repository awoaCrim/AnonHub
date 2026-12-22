import type { Agent, AgentPlugin } from "@yesimbot/agent-runtime";
import { createEventEntry, createInternalEvent } from "@yesimbot/agent-runtime";
import type { Part } from "@yesimbot/contracts/parts";
import { replyChannelId } from "@yesimbot/contracts/platforms";
import { errorFields, isRecord, type Clock, type Logger } from "@yesimbot/foundation";

import type { WillBatchDecision, WillState } from "../agents/will.js";
import type { ChannelContext } from "../channels/index.js";
import type { MessageBatchController, MessageBatchInput } from "../message-batches/index.js";
import { isEvent, isMessage, type Event, type Message } from "../messages/index.js";
import { partView } from "../messages/parts.js";
import type { TurnDeliveryTracker, TurnLedger } from "./turn-ledger.js";
import type { ChannelRuntimeOptions, RuntimeResult } from "./types.js";

/**
 * Decides what becomes of each input: asks Will, collects inputs the message-batch plugin holds back, picks the input a
 * batch answers, says which turn takes it (`route`), and keeps a reply from leaving before the inputs that came while it
 * was written are part of it. Starting the turn itself stays with the runtime (`startAdmitted`).
 *
 * Until a turn's reply is on its way, newer input belongs to that turn; from then on it waits for the next one.
 */
export class AdmissionGate {
  private controller: MessageBatchController | undefined;
  private readonly pendingInputs = new Map<string, MessageBatchInput>();
  /** Replies waiting for the held inputs to be let through. */
  private readonly waiting = new Set<() => void>();

  public constructor(
    private readonly deps: {
      readonly options: ChannelRuntimeOptions;
      readonly context: ChannelContext;
      readonly selfId: string;
      readonly clock: Clock;
      readonly logger: Logger;
      readonly ledger: TurnLedger;
      readonly agent: () => Agent;
      readonly observe: (input: Message | Event) => void;
      readonly state: () => WillState;
      readonly schedule: <T>(task: () => Promise<T>) => Promise<T>;
      readonly stopped: () => boolean;
      readonly startAdmitted: (input: MessageBatchInput, reservationId?: string, batchInputs?: readonly MessageBatchInput[]) => Promise<RuntimeResult>;
    },
  ) {}

  /** Whether a message-batch plugin is holding inputs back. */
  public get batching(): boolean {
    return this.controller !== undefined;
  }

  public async setup(): Promise<void> {
    const plugin = this.deps.options.messageBatch;
    if (!plugin) return;
    const controller = await plugin.setup(this.deps.context, (messages) => this.flush(messages), {
      flushInputs: (inputs) => this.flush(inputs),
    });
    if (this.deps.stopped()) {
      await controller.stop?.();
      return;
    }
    this.controller = controller;
  }

  /** Detaches the plugin and drops held inputs; resolves when the plugin has stopped. */
  public stop(): Promise<void> {
    const controller = this.controller;
    this.controller = undefined;
    this.pendingInputs.clear();
    this.released();
    return Promise.resolve(controller?.stop?.()).catch((cause) => this.deps.logger.warn("runtime.message_batch_stop_failed", { cause }));
  }

  public enqueue(input: MessageBatchInput): boolean {
    const controller = this.controller;
    if (!controller) return false;
    if (!isMessage(input) && (!this.deps.options.will.decideBatch || !controller.enqueueEvent)) return false;
    this.pendingInputs.set(input.id, input);
    try {
      const accepted = isMessage(input) ? controller.enqueue(input) : controller.enqueueEvent!(input);
      if (!accepted) this.pendingInputs.delete(input.id);
      return accepted;
    } catch (cause) {
      this.pendingInputs.delete(input.id);
      this.deps.observe(input);
      throw cause;
    }
  }

  /**
   * Which turn takes an admitted input: the running one while its reply has not gone out, else one of its own. A
   * background or event turn keeps its history and delivery to itself and never takes the user's input.
   */
  public route(ifBusy: "defer" | "join" | "reject", userInput: boolean): { readonly join: string; readonly tracker?: TurnDeliveryTracker } | undefined {
    const agent = this.deps.agent();
    const turnId = agent.getActiveTurnId();
    if (ifBusy !== "join" || turnId === null || !agent.canJoin()) return undefined;
    const tracker = this.deps.ledger.trackerOf(turnId);
    if (tracker ? !this.deps.ledger.open(tracker) || (userInput && !tracker.acceptsUserInput) : userInput) return undefined;
    return { join: turnId, ...(tracker ? { tracker } : {}) };
  }

  /**
   * Holds a conversation turn's first reply until everything said meanwhile is in it, for as long as the message-batch
   * plugin allows; what comes after that is answered next.
   */
  public plugin(): AgentPlugin {
    return {
      name: "core.admission",
      prepareStep: (_messages, { turnId, messages }) => {
        const tracker = this.deps.ledger.trackerOf(turnId);
        if (!tracker) return;
        for (const message of messages ?? []) tracker.unread.delete(message.id);
        // A reply that did not get through leaves the turn open again.
        tracker.sending = false;
      },
      beforeToolCall: async (call, { turnId, signal }) => {
        const tracker = this.deps.ledger.trackerOf(turnId);
        if (call.toolName !== "send_message" || !tracker?.acceptsUserInput || !this.deps.ledger.open(tracker) || !this.repliesHere(call.args)) return;
        const now = this.deps.clock.now();
        const left = (tracker.heldSince ??= now) + (this.controller?.maxWaitMs ?? Number.POSITIVE_INFINITY) - now;
        if (left > 0) await this.settled(left, signal);
        if (left > 0 && tracker.unread.size > 0) {
          this.deps.logger.info("runtime.reply_held", { turnId, unreadCount: tracker.unread.size });
          return { type: "block", reason: "这条回复还没有发出：写它的时候又来了新消息。把前后几条当成一次说的话，看完再发一份完整的回复。" };
        }
        tracker.sending = true;
      },
    };
  }

  /** Resolves once no input is on its way in or held back, the time is up, or the turn is cut off. */
  private async settled(maxMs: number, signal?: AbortSignal): Promise<void> {
    let ended = signal?.aborted === true;
    let resume: () => void = () => {};
    const end = () => {
      ended = true;
      resume();
    };
    /** Waits for one thing, or the end. */
    const until = (start: (resolve: () => void) => void) =>
      new Promise<void>((resolve) => {
        resume = resolve;
        start(resolve);
      });
    const over = () => ended || this.deps.stopped();
    const release = () => resume();
    const timer = Number.isFinite(maxMs) ? setTimeout(end, maxMs) : undefined;
    signal?.addEventListener("abort", end, { once: true });
    try {
      do {
        if (this.pendingInputs.size > 0 && !over()) await until(() => this.waiting.add(release));
        // The runtime's queue: an input being stored is not held yet, and a batch being let through has not reached its turn.
        if (!over()) await until((resolve) => void this.deps.schedule(async () => resolve()));
      } while (this.pendingInputs.size > 0 && !over());
    } finally {
      this.waiting.delete(release);
      signal?.removeEventListener("abort", end);
      clearTimeout(timer);
    }
  }

  private released(): void {
    if (this.pendingInputs.size > 0) return;
    for (const resolve of this.waiting) resolve();
    this.waiting.clear();
  }

  private repliesHere(args: unknown): boolean {
    const channel = isRecord(args) ? args.channel : undefined;
    const { platform, channelId } = this.deps.context;
    return typeof channel !== "string" || replyChannelId(platform, channel) === replyChannelId(platform, channelId);
  }

  public async decide(input: Message | Event): Promise<"wait" | "trigger"> {
    let decision: "wait" | "trigger";
    try {
      decision = await this.deps.options.will.decide(input, this.deps.state());
    } catch (cause) {
      this.deps.observe(input);
      throw cause;
    }
    await this.persistWillDecision([input.id], decision);
    return decision;
  }

  public async decideBatch(inputs: readonly MessageBatchInput[]): Promise<WillBatchDecision> {
    let decision: WillBatchDecision;
    try {
      decision = await this.deps.options.will.decideBatch!(inputs, this.deps.state());
    } catch (cause) {
      for (const input of inputs) this.deps.observe(input);
      throw cause;
    }
    await this.persistWillDecision(
      inputs.map((input) => input.id),
      decision.decision,
      {
        candidate: decision.candidate,
        reservationId: decision.reservationId,
      },
    );
    return decision;
  }

  private async persistWillDecision(inputIds: string[], decision: "wait" | "trigger", batch?: Record<string, unknown>): Promise<void> {
    const eventId = inputIds.at(-1)!;
    try {
      const debug = this.deps.options.will.debug?.();
      await this.deps.options.channel.conversation.storage.append(
        createEventEntry(createInternalEvent({ type: "will.decision", eventId, inputIds, decision, debug: batch ? { ...debug, batch } : debug })),
      );
    } catch (cause) {
      this.deps.logger.warn("runtime.will_decision_persist_failed", { eventId, cause });
    }
  }

  public flush(inputs: readonly MessageBatchInput[]): Promise<void> {
    const snapshot = [...inputs];
    if (snapshot.length === 0) return Promise.resolve();
    return this.deps.schedule(async () => {
      if (this.deps.stopped()) return;
      const pending: MessageBatchInput[] = [];
      for (const input of snapshot) {
        if (this.pendingInputs.get(input.id) !== input) continue;
        this.pendingInputs.delete(input.id);
        pending.push(input);
      }
      // Those waiting go on after this batch, whose turn is settled in this same task.
      this.released();
      if (pending.length === 0) return;
      const latest = pending.at(-1)!;

      if (this.deps.options.will.decideBatch) {
        let decision: WillBatchDecision;
        try {
          decision = await this.decideBatch(pending);
        } catch (cause) {
          this.deps.logger.warn("runtime.message_batch_will_failed", { eventId: latest.id, cause });
          return;
        }
        if (decision.decision === "wait") {
          for (const input of pending) this.deps.observe(input);
          this.deps.logger.debug("runtime.message_batch_flush", { size: pending.length, trigger: false, latestEventId: latest.id });
          return;
        }
        const result = await this.startBatchDecision(pending, decision);
        this.deps.logger.debug("runtime.message_batch_flush", {
          size: pending.length,
          trigger: true,
          latestEventId: latest.id,
          candidate: decision.candidate,
          reservationId: decision.reservationId,
          result: result.kind,
          activeTurnId: this.deps.state().activeTurnId,
        });
        return;
      }

      const triggering: MessageBatchInput[] = [];
      for (const input of pending) {
        if (this.deps.stopped()) return;
        let decision: "wait" | "trigger";
        try {
          decision = await this.decide(input);
        } catch (cause) {
          this.deps.logger.warn("runtime.message_batch_will_failed", { eventId: input.id, cause });
          continue;
        }
        if (this.deps.stopped()) return;
        if (decision === "trigger") triggering.push(input);
      }
      if (triggering.length === 0 || this.deps.stopped()) {
        for (const input of pending) this.deps.observe(input);
        this.deps.logger.debug("runtime.message_batch_flush", { size: pending.length, trigger: false, latestEventId: latest.id });
        return;
      }
      const selected = this.selectBatchRequest(pending, triggering);
      const result = await this.deps.startAdmitted(selected.input, undefined, pending);
      this.logBatchRequest(pending, selected.reason, selected.input, result);
      this.deps.logger.debug("runtime.message_batch_flush", {
        size: pending.length,
        trigger: true,
        latestEventId: latest.id,
        result: result.kind,
        activeTurnId: this.deps.state().activeTurnId,
      });
    });
  }

  /** Select by request direction, never by whether the sender has a tool grant. */
  private selectBatchRequest(inputs: readonly MessageBatchInput[], triggering = inputs): { input: MessageBatchInput; reason: string } {
    if (this.deps.context.type !== "direct") {
      for (let index = triggering.length - 1; index >= 0; index -= 1) {
        const input = triggering[index]!;
        if (isEvent(input) || input.data.quote?.author?.id === this.deps.selfId || mentionsBot(input.data.parts, this.deps.selfId)) {
          return { input, reason: "addressed-trigger" };
        }
      }
    }
    return { input: inputs.at(-1)!, reason: this.deps.context.type === "direct" ? "direct-latest" : "latest-fallback" };
  }

  /** One line per batch let through: what was in it, which input it answers and the turn that took it. */
  private logBatchRequest(inputs: readonly MessageBatchInput[], reason: string, selected?: MessageBatchInput, result?: RuntimeResult): void {
    this.deps.logger.info("runtime.message_batch_request", {
      platform: this.deps.context.platform.slice(0, 128),
      channelId: this.deps.context.channelId.slice(0, 128),
      selfId: this.deps.selfId.slice(0, 128),
      inputIds: inputs.slice(0, 32).map((input) => input.id.slice(0, 128)),
      inputCount: inputs.length,
      selectedInputId: selected?.id.slice(0, 128),
      reason,
      ...(result && result.kind !== "wait" ? { route: result.queued ? "queue" : result.kind, turnId: result.turnId } : {}),
    });
  }

  public async startBatchDecision(inputs: readonly MessageBatchInput[], decision: WillBatchDecision): Promise<RuntimeResult> {
    const candidate = decision.candidate;
    const selected = candidate
      ? {
          input: inputs.find(
            (input) =>
              typeof candidate.authorId === "string" &&
              candidate.authorId.length > 0 &&
              input.id === candidate.inputId &&
              batchInputAuthor(input, this.deps.selfId) === candidate.authorId,
          ),
          reason: "will-candidate",
        }
      : this.selectBatchRequest(inputs);
    if (!selected.input || this.deps.stopped()) {
      for (const input of inputs) this.deps.observe(input);
      this.logBatchRequest(inputs, this.deps.stopped() ? "stopped" : "invalid-candidate");
      if (decision.reservationId) {
        await this.deps.ledger.settleReservation(decision.reservationId, { kind: "release", reason: "start-failed" }).catch((cause) => {
          this.deps.logger.warn("runtime.will_reservation_settlement_failed", { reservationId: decision.reservationId, cause });
        });
      }
      return { kind: "wait", eventId: inputs.at(-1)!.id };
    }
    let result: RuntimeResult;
    try {
      result = await this.deps.startAdmitted(selected.input, decision.reservationId, inputs);
    } catch (cause) {
      if (decision.reservationId) {
        await this.deps.ledger.settleReservation(decision.reservationId, { kind: "release", reason: "start-failed" }).catch((error: unknown) => {
          this.deps.logger.warn("runtime.will_reservation_settlement_failed", { reservationId: decision.reservationId, ...errorFields(error) });
        });
      }
      throw cause;
    }
    this.logBatchRequest(inputs, selected.reason, selected.input, result);
    return result;
  }
}

function mentionsBot(parts: readonly Part[], selfId: string): boolean {
  return parts.some((part) => {
    const element = partView(part);
    if (element.type === "quote" || element.type === "reply") return false;
    if (element.type === "at" && element.attrs.type !== "all" && element.attrs.type !== "here" && String(element.attrs.id ?? "") === selfId) return true;
    return mentionsBot(element.children, selfId);
  });
}

function batchInputAuthor(input: MessageBatchInput, selfId: string): string | undefined {
  if (isMessage(input)) return input.data.user.id || undefined;
  const data = input.data as unknown as { readonly eventType?: string; readonly actorId?: unknown; readonly targetId?: unknown };
  return data.eventType === "notice.poke" && data.targetId === selfId && typeof data.actorId === "string" && data.actorId.length > 0 ? data.actorId : undefined;
}
