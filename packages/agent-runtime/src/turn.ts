import { systemClock } from "@yesimbot/foundation";
import type { LanguageModelUsage } from "ai";

import { AgentBusyError, AgentJoinClosedError } from "./errors.js";
import { createRandomId } from "./id.js";
import type { AgentMessage } from "./message.js";

/** Default time for callers that pass none; Core passes its own. */
const clock = systemClock();

export type BusyBehavior = "defer" | "join" | "reject";

export type AgentHistoryMode = "conversation" | "event";

export type TurnStatus = "queued" | "running" | "done" | "failed" | "aborted";

export interface TurnRequest {
  readonly turnId: string;
  readonly submittedAt: number;
  readonly messages: AgentMessage[];
  readonly signal: AbortSignal;
  readonly historyMode: AgentHistoryMode;
  /** False once the turn has taken its last joined inputs; later inputs start their own turn. */
  readonly joinable: boolean;
  addJoined(messages: AgentMessage[], persistence?: Promise<void>): void;
  /** Takes the joined inputs; `final` closes the turn to joins when there are none. */
  drainJoined(options?: { final?: boolean }): Promise<AgentMessage[]>;
}

export interface TurnQueueOptions {
  onRun(request: TurnRequest): Promise<TurnResult>;
}

export interface TurnError {
  name: string;
  message: string;
  cause?: string;
}

export interface TurnResult {
  turnId: string;
  status: Exclude<TurnStatus, "queued" | "running">;
  messages: AgentMessage[];
  error?: TurnError;
  usage?: Partial<LanguageModelUsage>;
  /** Usage from the latest actual provider step, kept separate from cumulative turn usage. */
  latestStepUsage?: Partial<LanguageModelUsage>;
}

export interface AgentWaitOptions {
  signal?: AbortSignal;
}

interface QueuedTurn {
  request: TurnRequest;
  controller: AbortController;
}

export function createTurnQueue(options: TurnQueueOptions) {
  const queue: QueuedTurn[] = [];
  const idleWaiters = new Set<{ resolve: () => void; reject: (error: unknown) => void; signal?: AbortSignal; onAbort?: () => void }>();

  let active: QueuedTurn | undefined;
  let activeDone: Promise<void> | undefined;
  let pumping = false;

  const isIdle = () => active === undefined && queue.length === 0 && !pumping;

  const notifyIdleWaiters = () => {
    if (!isIdle()) {
      return;
    }

    for (const waiter of [...idleWaiters]) {
      idleWaiters.delete(waiter);
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      waiter.resolve();
    }
  };

  async function pump() {
    if (active || pumping) {
      return;
    }

    const next = queue.shift();
    if (!next) {
      notifyIdleWaiters();
      return;
    }

    pumping = true;
    active = next;

    let settleActive!: () => void;
    activeDone = new Promise<void>((resolve) => {
      settleActive = resolve;
    });

    try {
      await options.onRun(next.request);
    } finally {
      active = undefined;
      const done = settleActive;
      activeDone = undefined;
      pumping = false;
      done();
      void pump();
      notifyIdleWaiters();
    }
  }

  return {
    get activeTurnId() {
      return active?.request.turnId;
    },
    isIdle,
    canJoin: () => active?.request.joinable === true,
    enqueue(messages: AgentMessage[], behavior: BusyBehavior = "defer", persistence?: Promise<void>, historyMode: AgentHistoryMode = "conversation") {
      if (active && behavior === "reject") {
        throw new AgentBusyError();
      }

      if (active && behavior === "join") {
        if (!active.request.joinable) throw new AgentJoinClosedError();
        active.request.addJoined(messages, persistence);
        return active.request.turnId;
      }

      const queued = createQueuedTurn(messages, historyMode);
      queue.push(queued);
      void pump();
      return queued.request.turnId;
    },
    /** Replace only an exact pending turn, retaining its FIFO position and stream identity. */
    replaceQueued(turnId: string, messages: AgentMessage[]): AgentMessage[] | undefined {
      const pending = queue.find((turn) => turn.request.turnId === turnId);
      if (!pending) return undefined;
      return pending.request.messages.splice(0, pending.request.messages.length, ...messages);
    },
    wait(options: AgentWaitOptions = {}) {
      const { signal } = options;

      if (signal?.aborted) {
        return Promise.reject(createAbortError());
      }

      if (isIdle()) {
        return Promise.resolve();
      }

      return new Promise<void>((resolve, reject) => {
        const waiter: { resolve: () => void; reject: (error: unknown) => void; signal?: AbortSignal; onAbort?: () => void } = { resolve, reject, signal };

        waiter.onAbort = () => {
          idleWaiters.delete(waiter);
          reject(createAbortError());
        };

        idleWaiters.add(waiter);
        signal?.addEventListener("abort", waiter.onAbort, { once: true });
      });
    },
    async interrupt(reason?: unknown) {
      if (!active) {
        return;
      }

      if (!active.controller.signal.aborted) {
        active.controller.abort(reason);
      }

      await activeDone?.then(
        () => undefined,
        () => undefined,
      );
    },
  };
}

function createQueuedTurn(messages: AgentMessage[], historyMode: AgentHistoryMode): QueuedTurn {
  const controller = new AbortController();
  const joined: AgentMessage[] = [];
  const joinedPersistence: Promise<void>[] = [];
  let joinable = true;

  const request: TurnRequest = {
    turnId: createRandomId(),
    submittedAt: clock.now(),
    messages: [...messages],
    signal: controller.signal,
    historyMode,
    get joinable() {
      return joinable;
    },
    addJoined(nextMessages, persistence) {
      joined.push(...nextMessages);
      if (persistence) {
        joinedPersistence.push(persistence);
      }
    },
    async drainJoined({ final = false } = {}) {
      while (joinedPersistence.length > 0) {
        const pending = joinedPersistence.splice(0, joinedPersistence.length);
        await Promise.all(pending);
      }
      const drained = joined.splice(0, joined.length);
      // Synchronous with the check: no input can join between the last drain and the close.
      if (final && drained.length === 0) joinable = false;
      return drained;
    },
  };

  return { request, controller };
}

function createAbortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}
