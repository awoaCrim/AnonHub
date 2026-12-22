import { manualClock } from "@yesimbot/foundation";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Message } from "../src/messages/index.js";
import { AdmissionGate } from "../src/runtimes/admission.js";
import type { TurnDeliveryTracker } from "../src/runtimes/turn-ledger.js";

const MAX_WAIT_MS = 30_000;
const clock = manualClock(0);

beforeEach(() => {
  vi.useFakeTimers();
  clock.set(0);
});
afterEach(() => vi.useRealTimers());

const pass = async (ms: number) => {
  clock.advance(ms);
  await vi.advanceTimersByTimeAsync(ms);
};

/** A turn about to send its reply, behind a message-batch plugin that holds whatever comes. */
async function fixture() {
  const tracker: TurnDeliveryTracker = { acceptsUserInput: true, delivered: false, unread: new Set(), sending: false, active: true, settled: false };
  let tail: Promise<unknown> = Promise.resolve();
  const gate = new AdmissionGate({
    options: {
      messageBatch: { priority: 0, match: () => true, setup: () => ({ enqueue: () => true, maxWaitMs: MAX_WAIT_MS }) },
      will: { decide: () => "wait" },
      channel: { conversation: { storage: { append: async () => {} } } },
    },
    context: { type: "guild", platform: "test", channelId: "room", guildId: "room" },
    selfId: "bot",
    clock,
    logger: { info() {}, warn() {}, debug() {} },
    ledger: { trackerOf: () => tracker, open: () => true },
    observe() {},
    state: () => ({}),
    schedule: (task: () => Promise<unknown>) => (tail = tail.then(task)),
    stopped: () => false,
  } as never);
  await gate.setup();
  const input = (id: string) => ({ id, type: "yesimbot.message", role: "custom", data: { messageId: id, parts: [] } }) as unknown as Message;
  const reply = (signal = new AbortController().signal) => {
    const state = { done: false, blocked: false };
    void Promise.resolve(gate.plugin().beforeToolCall!({ toolName: "send_message", args: {} } as never, { turnId: "t", signal } as never)).then((result) => {
      state.done = true;
      state.blocked = result?.type === "block";
    });
    return state;
  };
  const waiting = (gate as unknown as { waiting: Set<unknown> }).waiting;
  return { gate, tracker, input, reply, waiting };
}

it("lets a reply go once it has waited the longest allowed over the whole turn", async () => {
  const { gate, tracker, input, reply, waiting } = await fixture();
  gate.enqueue(input("a"));
  const first = reply();
  await pass(20_000);
  expect(first.done).toBe(false);
  // The batch joins the turn: the reply is written again.
  tracker.unread.add("a");
  await gate.flush([...(gate as unknown as { pendingInputs: Map<string, Message> }).pendingInputs.values()]);
  await pass(0);
  expect(first).toEqual({ done: true, blocked: true });
  tracker.unread.clear();
  // The room goes on talking: only what is left of the time is waited.
  gate.enqueue(input("b"));
  const second = reply();
  await pass(9_999);
  expect(second.done).toBe(false);
  await pass(1);
  expect(second).toEqual({ done: true, blocked: false });
  expect(tracker.sending).toBe(true);
  expect(waiting.size).toBe(0);
  // A send that failed, with more already in the turn: no waiting and no rewriting again.
  tracker.unread.add("c");
  const third = reply();
  await pass(0);
  expect(third).toEqual({ done: true, blocked: false });
});

it("leaves nothing behind when the turn is cut off while its reply waits", async () => {
  const { gate, input, reply, waiting } = await fixture();
  gate.enqueue(input("a"));
  const turn = new AbortController();
  const removed = vi.spyOn(turn.signal, "removeEventListener");
  const held = reply(turn.signal);
  await pass(1_000);
  expect(waiting.size).toBe(1);
  turn.abort();
  await pass(0);
  expect(held.done).toBe(true);
  expect(waiting.size).toBe(0);
  expect(removed).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
