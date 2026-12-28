import type { Agent, AgentPlugin } from "@yesimbot/agent-runtime";
import { AppError, errorFields, retry, type Logger } from "@yesimbot/foundation";

import type { WillEngine, WillReservationOutcome } from "../agents/will.js";
import type { MessageBatchInput } from "../message-batches/index.js";
import { RUNTIME_ERRORS } from "./errors.js";
import type { TurnStopwatch } from "./turn-timing.js";
import type { RuntimeResult } from "./types.js";

export interface TurnDeliveryTracker {
  /** Runs for a turn that answers chat messages. */
  readonly stopwatch?: TurnStopwatch;
  readonly reservationId?: string;
  /** User input may only join a visible conversation containing user messages. */
  readonly acceptsUserInput: boolean;
  turnId?: string;
  delivered: boolean;
  /** User input that joined the running turn and no model request that saw it has delivered a reply to yet. */
  readonly awaiting: Set<string>;
  /** The inputs the turn's latest model request saw, while some joined input awaits a reply. */
  seen?: ReadonlySet<string>;
  /** Its reply is on its way to the platform. */
  sending: boolean;
  /** A tool that posts to the channel was called, whether or not it got through. */
  sendAttempted?: boolean;
  active: boolean;
  deliveredMessageId?: string;
  settled: boolean;
  settlement?: Promise<void>;
}

/**
 * Per-turn delivery state of one channel: which tracker belongs to which turn, which turns are silent, the one queued
 * ordinary chat turn that newer input may still join, and the Will reservation each turn settles exactly once.
 */
export class TurnLedger {
  private readonly trackers = new Map<string, TurnDeliveryTracker>();
  private pending: { readonly turnId: string; readonly tracker: TurnDeliveryTracker } | undefined;
  /** Turns started by a silent post; authored `send_message` is blocked for them. */
  private readonly silent = new Set<string>();

  public constructor(
    private readonly deps: {
      /** The agent is built after the ledger, because its plugins come from it. */
      readonly agent: () => Agent;
      readonly will: WillEngine;
      readonly logger: Logger;
    },
  ) {}

  public trackerOf(turnId: string): TurnDeliveryTracker | undefined {
    return this.trackers.get(turnId);
  }

  public activeTracker(): TurnDeliveryTracker | undefined {
    const active = this.deps.agent().getActiveTurnId();
    return active === null ? undefined : this.trackers.get(active);
  }

  public isSilent(turnId: string): boolean {
    return this.silent.has(turnId);
  }

  public markSilent(turnId: string): void {
    this.silent.add(turnId);
  }

  public setPending(turnId: string, tracker: TurnDeliveryTracker): void {
    this.pending = { turnId, tracker };
  }

  /** Whether an ordinary chat turn waits behind the running one, still open to newer input. */
  public get queued(): boolean {
    const { pending } = this;
    return !!pending && this.trackers.get(pending.turnId) === pending.tracker && this.deps.agent().getActiveTurnId() !== pending.turnId;
  }

  public clearPending(): void {
    this.pending = undefined;
  }

  public bind(tracker: TurnDeliveryTracker, turnId: string): void {
    if (tracker.turnId && tracker.turnId !== turnId) {
      this.deps.logger.warn("runtime.will_reservation_turn_mismatch", {
        expectedTurnId: tracker.turnId,
        actualTurnId: turnId,
        reservationId: tracker.reservationId,
      });
      return;
    }
    const existing = this.trackers.get(turnId);
    if (existing && existing !== tracker) {
      this.deps.logger.warn("runtime.delivery_tracker_collision", { turnId, reservationId: tracker.reservationId });
      return;
    }
    tracker.turnId = turnId;
    this.trackers.set(turnId, tracker);
  }

  /** Forgets a finished turn's tracker and silence. */
  public release(tracker: TurnDeliveryTracker): void {
    if (!tracker.turnId) return;
    this.silent.delete(tracker.turnId);
    if (this.trackers.get(tracker.turnId) === tracker) this.trackers.delete(tracker.turnId);
  }

  /**
   * Whether newer input still belongs to the turn: once its reply is on its way, what comes next is another turn's,
   * unless input that joined it still waits for one.
   */
  public open(tracker: TurnDeliveryTracker): boolean {
    return tracker.active && !tracker.sending && this.unanswered(tracker);
  }

  /** Whether the turn owes a reply: it delivered nothing, or input that joined it has not been answered. */
  public unanswered(tracker: TurnDeliveryTracker): boolean {
    return !tracker.delivered || tracker.awaiting.size > 0;
  }

  /** Records a delivered message: it answers the joined input its request saw; the first one commits the Will reservation. */
  public recordDelivered(turnId: string, messageId: string): void {
    const tracker = this.trackers.get(turnId);
    for (const id of tracker?.seen ?? []) tracker?.awaiting.delete(id);
    if (!tracker?.active || tracker.settled || tracker.delivered) return;
    tracker.delivered = true;
    tracker.deliveredMessageId = messageId;
    if (tracker.reservationId) {
      const settlement = this.settle(tracker, { kind: "commit", turnId, messageId });
      settlement.catch((cause: unknown) =>
        this.deps.logger.warn("runtime.will_reservation_settlement_failed", { reservationId: tracker.reservationId, outcome: "commit", ...errorFields(cause) }),
      );
    }
  }

  public settle(tracker: TurnDeliveryTracker, outcome: WillReservationOutcome): Promise<void> {
    if (!tracker.reservationId || tracker.settled) return Promise.resolve();
    if (tracker.settlement) return tracker.settlement;
    const settlement = this.settleReservation(tracker.reservationId, outcome).then(() => {
      tracker.settled = true;
    });
    let tracked!: Promise<void>;
    tracked = settlement.finally(() => {
      if (tracker.settlement === tracked) tracker.settlement = undefined;
    });
    tracker.settlement = tracked;
    return tracked;
  }

  public async settleAtTerminal(tracker: TurnDeliveryTracker, outcome: WillReservationOutcome): Promise<void> {
    const active = tracker.settlement;
    if (active)
      await active.catch((cause: unknown) =>
        this.deps.logger.warn("runtime.will_reservation_settlement_failed", {
          reservationId: tracker.reservationId,
          outcome: outcome.kind,
          ...errorFields(cause),
        }),
      );
    if (!tracker.settled) await this.settle(tracker, outcome);
  }

  public async settleReservation(reservationId: string, outcome: WillReservationOutcome): Promise<void> {
    const { will, logger } = this.deps;
    const settle = will.settleReservation;
    if (!settle) throw new AppError(RUNTIME_ERRORS.runtime_setup_conflict, { effect: "none", detail: "reservation without settlement" });
    await retry(
      async (attempt) => {
        try {
          await settle.call(will, reservationId, outcome);
        } catch (cause) {
          logger.warn("runtime.will_reservation_settlement_retry", { reservationId, outcome, attempt, cause });
          throw cause;
        }
      },
      { attempts: 3, classify: () => "transient", effect: "idempotent", backoff: { baseMs: 0, factor: 1, maxMs: 0, jitter: false } },
    );
  }

  /**
   * Makes a newer ordinary chat input the queued turn's current one, its earlier inputs kept as context, so the turn
   * starts on the latest message; undefined when no queued turn took it.
   */
  public async joinPending(input: MessageBatchInput, batchInputs: readonly MessageBatchInput[], reservationId?: string): Promise<RuntimeResult | undefined> {
    const pending = this.pending;
    if (pending && this.deps.agent().replaceQueued(pending.turnId, input, { contextMessages: batchInputs.filter((candidate) => candidate !== input) })) {
      if (reservationId) {
        await this.settleReservation(reservationId, { kind: "release", turnId: pending.turnId, reason: "coalesced-pending-turn" });
      }
      return { kind: "join", eventId: input.id, turnId: pending.turnId, queued: true };
    }
    this.pending = undefined;
    return undefined;
  }

  /** Silent posts must not reach the channel, so `send_message` is refused for their turns. */
  public silentTurnPlugin(): AgentPlugin {
    return {
      name: "core.silent-turn",
      beforeToolCall: (call, context) => {
        return call.toolName === "send_message" && this.silent.has(context.turnId)
          ? { type: "block", reason: "本轮是静默后台任务，不能向频道发送消息。完成任务后调用 finish 结束本轮。" }
          : { type: "allow" };
      },
    };
  }
}
