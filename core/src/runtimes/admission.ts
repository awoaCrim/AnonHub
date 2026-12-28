import type { Agent, AgentPlugin } from "@yesimbot/agent-runtime";
import { createEventEntry, createInternalEvent } from "@yesimbot/agent-runtime";
import type { Part } from "@yesimbot/contracts/parts";
import { replyChannelId } from "@yesimbot/contracts/platforms";
import { errorFields, isRecord, type Logger } from "@yesimbot/foundation";

import type { WillBatchDecision, WillState } from "../agents/will.js";
import type { ChannelContext } from "../channels/index.js";
import type { MessageBatchController, MessageBatchInput } from "../message-batches/index.js";
import { isEvent, isMessage, type Event, type Message } from "../messages/index.js";
import { partView } from "../messages/parts.js";
import type { TurnDeliveryTracker, TurnLedger } from "./turn-ledger.js";
import type { ChannelRuntimeOptions, RuntimeResult } from "./types.js";

/**
 * Decides what becomes of each input: asks Will, collects inputs the message-batch plugin holds back, picks the input a
 * batch answers, and says which turn takes it (`route`). Starting the turn itself stays with the runtime (`startAdmitted`).
 *
 * Until a turn's reply is on its way, newer input belongs to that turn's next request; from then on it waits for the next
 * turn. A written reply always goes out: newer input never holds it back. The batch plugin only decides when a turn starts:
 * the next request of a running turn, and a queued turn about to start, also take what the plugin still holds, so the
 * model always answers with everything that arrived in view.
 */
export class AdmissionGate {
  private controller: MessageBatchController | undefined;
  private readonly pendingInputs = new Map<string, MessageBatchInput>();

  public constructor(
    private readonly deps: {
      readonly options: ChannelRuntimeOptions;
      readonly context: ChannelContext;
      readonly selfId: string;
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

  /** Notes which inputs each model request saw, and when a conversation turn's reply leaves for this channel. */
  public plugin(): AgentPlugin {
    return {
      name: "core.admission",
      prepareStep: (_messages, { turnId, messages }) => {
        const tracker = this.deps.ledger.trackerOf(turnId);
        if (!tracker) return;
        if (tracker.awaiting.size && messages) tracker.seen = new Set(messages.map((message) => message.id));
        // A reply that did not get through leaves the turn open again.
        tracker.sending = false;
      },
      beforeToolCall: (call, { turnId }) => {
        const tracker = this.deps.ledger.trackerOf(turnId);
        if (call.toolName === "send_message" && tracker?.acceptsUserInput && this.repliesHere(call.args)) tracker.sending = true;
      },
      afterToolCall: async (call, { turnId }) => {
        const tracker = this.deps.ledger.trackerOf(turnId);
        // `finish` ends the turn: what is held starts the next one in its own time.
        if (!tracker?.acceptsUserInput || call.toolName === "finish") return;
        // The reply is out, but input that joined after it was written keeps the turn going.
        if (tracker.delivered && tracker.awaiting.size) tracker.sending = false;
        if (this.deps.ledger.open(tracker)) await this.controller?.release?.();
      },
      onTurnFinish: async () => {
        if (this.deps.ledger.queued) await this.controller?.release?.();
      },
    };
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
