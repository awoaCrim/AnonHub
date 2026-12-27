import type { AgentInternalEvent } from "@yesimbot/agent-runtime";
import { expect, it } from "vitest";

import { TurnStopwatch } from "../src/runtimes/turn-timing.js";

const event = (type: string, timestamp: number, extra: object = {}) => ({ type, timestamp, id: "e", turnId: "t", ...extra }) as unknown as AgentInternalEvent;
const tool = (type: string, at: number, toolName: string, toolCallId = toolName) => event(type, at, { toolName, toolCallId });

it("splits the wait for the first reply into parts that add up to it", () => {
  const watch = new TurnStopwatch(1000, 1500);
  watch.see(event("turn.start", 4000));
  watch.prepared(4100, 4600);
  watch.see(tool("tool.start", 7000, "computer_exec"));
  watch.see(tool("tool.start", 7500, "read"));
  watch.see(tool("tool.failed", 8000, "read"));
  watch.see(tool("tool.done", 9000, "computer_exec"));
  // Read off the stream after the next request was already being prepared.
  watch.prepared(9000, 9200);
  watch.see(tool("tool.start", 10_000, "send_message"));
  watch.replied(10_400);
  watch.replied(12_000);
  watch.see(tool("tool.done", 10_500, "send_message"));
  watch.see(tool("tool.start", 11_000, "computer_exec", "later"));
  const timing = watch.finish("t", 20_000)!;
  expect(timing).toEqual({
    turnId: "t",
    receivedAt: 1000,
    firstReplyMs: 9400,
    totalMs: 19_000,
    heldMs: 500,
    queuedMs: 2500,
    contextMs: 700,
    modelMs: 100 + 2400 + 800,
    toolsMs: 2000,
    sendMs: 400,
    slowestTool: { name: "computer_exec", ms: 2000 },
  });
  const { heldMs, queuedMs, contextMs, modelMs, toolsMs, sendMs } = timing;
  expect(heldMs + queuedMs + contextMs + modelMs + toolsMs + sendMs).toBe(timing.firstReplyMs);
});

it("covers the whole turn when nothing was sent, and nothing for a turn that never started", () => {
  const watch = new TurnStopwatch(0, 0);
  expect(watch.finish("t", 10)).toBeUndefined();
  watch.see(event("turn.start", 100));
  watch.see(tool("tool.start", 300, "finish"));
  const timing = watch.finish("t", 500)!;
  expect(timing).not.toHaveProperty("firstReplyMs");
  expect(timing).toMatchObject({ totalMs: 500, queuedMs: 100, modelMs: 200, toolsMs: 200, slowestTool: { name: "finish", ms: 200 } });
});
