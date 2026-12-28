import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { currentModelRequestContext, jsonSchema, type AgentInternalEvent, type AgentPlugin, type TurnResult } from "@yesimbot/agent-runtime";
import { textPart } from "@yesimbot/contracts/parts";
import { configureLogging, type LogRecord } from "@yesimbot/foundation";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

import type { WillEngine } from "../src/agents/will.js";
import { Channel } from "../src/channels/index.js";
import type { MessageBatchInput, MessageBatchPlugin } from "../src/message-batches/index.js";
import type { EventRecord, MessageRecord } from "../src/messages/index.js";
import { ChannelRuntime } from "../src/runtimes/channel.js";
import { defaultConfig, TestEvents, currentBodies, promptTexts } from "./helpers/index.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
  vi.restoreAllMocks();
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let stepNumber = 0;
function step(text?: string, tools: { name: string; input?: object }[] = []) {
  const stepId = ++stepNumber;
  const parts: LanguageModelV3StreamPart[] = [{ type: "stream-start", warnings: [] }];
  if (text) parts.push({ type: "text-start", id: "text" }, { type: "text-delta", id: "text", delta: text }, { type: "text-end", id: "text" });
  for (const [index, tool] of tools.entries())
    parts.push({ type: "tool-call", toolCallId: `call-${stepId}-${index}`, toolName: tool.name, input: JSON.stringify(tool.input ?? {}) });
  parts.push({
    type: "finish",
    finishReason: { unified: tools.length ? "tool-calls" : "stop", raw: undefined },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
  });
  return { stream: convertArrayToReadableStream(parts) };
}

const sends = new WeakSet<object>();
/** Web chat shows only what send_message sends. Sending does not end the turn; the fixture then finishes it. */
function say(text: string) {
  const result = step(undefined, [{ name: "send_message", input: { done: true, messages: [text] } }]);
  sends.add(result);
  return result;
}

/** The same on a chat platform, whose send_message takes parts. */
function sayParts(text: string) {
  const result = step(undefined, [{ name: "send_message", input: { done: true, parts: [{ kind: "text", text }] } }]);
  sends.add(result);
  return result;
}

type StreamResult = ReturnType<typeof step>;

async function fixture(options: {
  stream: (request: LanguageModelV3CallOptions, index: number) => StreamResult | Promise<StreamResult>;
  plugin?: AgentPlugin;
  platform?: string;
  group?: boolean;
  will?: WillEngine;
  batch?: MessageBatchPlugin;
  send?: (channel: string, content: unknown) => Promise<string[]>;
}) {
  const root = await mkdtemp(join(tmpdir(), "yesimbot-input-interrupt-"));
  const platform = options.platform ?? "web";
  const scope = options.group
    ? { type: "guild" as const, platform, selfId: "bot", channelId: "room", guildId: "room" }
    : { type: "direct" as const, platform, selfId: "bot", channelId: "owner", userId: "owner" };
  const channel = new Channel(scope, root);
  await channel.conversation.init();
  const requests: { turnId?: string; options: LanguageModelV3CallOptions }[] = [];
  const finished: TurnResult[] = [];
  const events: AgentInternalEvent[] = [];
  // Per turn: how many user messages the request that sent had. Nothing new since then means the turn is done.
  const sentTurns = new Map<string | undefined, number>();
  const model = new MockLanguageModelV3({
    async doStream(request) {
      const turnId = currentModelRequestContext()?.turnId;
      const users = request.prompt.filter((message) => message.role === "user").length;
      // The finish after a send is not one of the scripted requests.
      if (sentTurns.get(turnId) === users) return step(undefined, [{ name: "finish" }]);
      sentTurns.delete(turnId);
      const index = requests.length;
      requests.push({ turnId, options: request });
      const result = await options.stream(request, index);
      if (sends.has(result)) sentTurns.set(turnId, users);
      return result;
    },
  });
  const createMessage = vi.fn(async (_channel: string, _content: unknown) => [{ id: `web-${createMessage.mock.calls.length}` }]);
  const sendMessage = vi.fn(options.send ?? (async (_channel: string, _content: unknown) => [`sent-${sendMessage.mock.calls.length}`]));
  const activity = vi.fn();
  const delivered = vi.fn();
  const ctx = new TestEvents();
  ctx.on("yesimbot/turn", activity);
  ctx.on("yesimbot/delivered", delivered);
  const runtime = new ChannelRuntime(ctx, {
    channel,
    bot: { platform, selfId: "bot", createMessage, sendMessage } as never,
    model,
    will: options.will ?? { decide: () => "trigger" },
    config: defaultConfig({ basePath: root, modelRetries: 0, customInnerThought: false, pacing: { charactersPerSecond: 100, maxTotalDelayMs: 0 } }),
    readImagePolicy: { mode: "unavailable" },
    messageBatch: options.batch,
    plugins: [
      {
        name: "interrupt-observer",
        init: ({ channel }) => {
          channel.subscribe("internal", (event) => {
            events.push(event);
          });
        },
        onTurnFinish: (result) => {
          finished.push(result);
        },
      },
      ...(options.plugin ? [options.plugin] : []),
    ],
  });
  await runtime.init();
  cleanup.push(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  let inputNumber = 0;
  const input = (text: string): MessageRecord => ({
    platform,
    selfId: "bot",
    timestamp: Date.now(),
    channel: { id: scope.channelId, type: options.group ? 0 : 1 },
    user: { id: "owner", name: "Owner" },
    messageId: `input-${++inputNumber}`,
    parts: [textPart(text)],
  });
  const event = (text: string): EventRecord<"task.result"> => ({
    eventType: "task.result",
    platform,
    selfId: "bot",
    timestamp: Date.now(),
    channel: { id: scope.channelId, type: options.group ? 0 : 1 },
    task: { id: text, status: "succeeded" },
    text,
  });
  return { runtime, channel, requests, finished, events, createMessage, sendMessage, activity, delivered, input, event };
}

it.each([false, true])("sends the reply it was writing, then answers a message sent meanwhile in the same turn's next request (group: %s)", async (group) => {
  const entered = gate();
  const release = gate();
  const send = group ? sayParts : say;
  const f = await fixture({
    platform: group ? "test" : "web",
    group,
    stream: async (_request, index) => {
      if (index === 0) {
        entered.resolve();
        await release.promise;
        return send("FIRST_ANSWER");
      }
      return send("LATEST_ANSWER");
    },
  });
  cleanup.unshift(async () => {
    release.resolve();
  });
  const first = await f.runtime.handle(f.input("USER_A_UNIQUE"));
  await entered.promise;
  const latest = await f.runtime.handle(f.input("USER_B_UNIQUE"));
  expect(latest.kind).toBe("join");
  expect(f.requests[0]!.options.abortSignal?.aborted).toBe(false);
  release.resolve();
  if (first.kind !== "run") throw Error("expected run");
  expect(await first.outcome).toMatchObject({ status: "done", delivered: true });
  await f.runtime.wait();
  expect(f.requests).toHaveLength(2);
  expect(new Set(f.requests.map((request) => request.turnId)).size).toBe(1);
  expect(JSON.stringify(f.requests[0]!.options.prompt)).not.toContain("USER_B_UNIQUE");
  const prompt = JSON.stringify(f.requests[1]!.options.prompt);
  for (const text of ["USER_A_UNIQUE", "USER_B_UNIQUE"]) expect(prompt.split(text)).toHaveLength(2);
  expect(prompt).toContain("FIRST_ANSWER");
  expect(currentBodies(promptTexts(f.requests[1]!.options.prompt))).toEqual(["USER_B_UNIQUE"]);
  const sent = (group ? f.sendMessage : f.createMessage).mock.calls;
  expect(sent).toHaveLength(2);
  expect(JSON.stringify(sent[0])).toContain("FIRST_ANSWER");
  expect(JSON.stringify(sent[1])).toContain("LATEST_ANSWER");
});

it("gives a message sent after the reply went out a turn of its own, one turn for all of them", async () => {
  const transport = gate();
  const release = gate();
  const f = await fixture({
    platform: "test",
    stream: (_request, index) => (index === 0 ? sayParts("FIRST_ANSWER") : sayParts("SECOND_ANSWER")),
    send: async () => {
      transport.resolve();
      await release.promise;
      return [`sent-${f.sendMessage.mock.calls.length}`];
    },
  });
  cleanup.unshift(async () => {
    release.resolve();
  });
  const first = await f.runtime.handle(f.input("USER_A_UNIQUE"));
  await transport.promise;
  const second = await f.runtime.handle(f.input("USER_B_UNIQUE"));
  expect(second).toMatchObject({ kind: "run", queued: true });
  const third = await f.runtime.handle(f.input("USER_C_UNIQUE"));
  if (first.kind !== "run" || second.kind !== "run") throw Error("expected run");
  expect(third).toMatchObject({ kind: "join", turnId: second.turnId, queued: true });
  release.resolve();
  await second.done;
  expect(f.finished.map((result) => result.status)).toEqual(["done", "done"]);
  expect(f.sendMessage.mock.calls).toHaveLength(2);
  expect(currentBodies(promptTexts(f.requests[1]!.options.prompt))).toEqual(["USER_C_UNIQUE"]);
  expect(JSON.stringify(f.requests[1]!.options.prompt)).toContain("USER_B_UNIQUE");
});

it("says why a turn failed when a message that joined before its reply got no answer", async () => {
  const entered = gate();
  const release = gate();
  const f = await fixture({
    stream: async (_request, index) => {
      if (index === 0) {
        entered.resolve();
        await release.promise;
        return say("FIRST_ANSWER");
      }
      throw new Error("model service down");
    },
  });
  cleanup.unshift(async () => {
    release.resolve();
  });
  const first = await f.runtime.handle(f.input("FAIL_A"));
  await entered.promise;
  expect((await f.runtime.handle(f.input("FAIL_B"))).kind).toBe("join");
  release.resolve();
  if (first.kind !== "run") throw Error("expected run");
  expect(await first.outcome).toMatchObject({ status: "failed", delivered: true });
  const ended = f.activity.mock.calls.map(([event]) => event as { active: boolean; failure?: string }).filter((event) => !event.active);
  expect(ended).toHaveLength(1);
  expect(ended[0]!.failure).toBeTruthy();
});

it("lets a running tool finish and gives a message sent meanwhile to the next step", async () => {
  const entered = gate();
  const release = gate();
  const execute = vi.fn(async () => {
    entered.resolve();
    await release.promise;
    return { found: "TOOL_RESULT_UNIQUE" };
  });
  const f = await fixture({
    stream: (_request, index) => (index === 0 ? step(undefined, [{ name: "lookup" }]) : say("AFTER_TOOL")),
    plugin: {
      name: "slow-tool",
      tools: [
        {
          name: "lookup",
          capability: { platforms: ["web"], executionKind: "read" },
          inputSchema: jsonSchema({ type: "object" }),
          execute,
        },
      ],
    },
  });
  cleanup.unshift(async () => {
    release.resolve();
  });
  const first = await f.runtime.handle(f.input("TOOL_A"));
  await entered.promise;
  expect((await f.runtime.handle(f.input("TOOL_B"))).kind).toBe("join");
  release.resolve();
  if (first.kind !== "run") throw Error("expected run");
  await first.done;
  await f.runtime.wait();
  expect(execute).toHaveBeenCalledOnce();
  expect(f.finished.map((result) => result.status)).toEqual(["done"]);
  const prompt = JSON.stringify(f.requests[1]!.options.prompt);
  expect(prompt).toContain("TOOL_RESULT_UNIQUE");
  expect(currentBodies(promptTexts(f.requests[1]!.options.prompt))).toEqual(["TOOL_B"]);
  expect(f.createMessage.mock.calls.map(([, content]) => content)).toEqual([[textPart("AFTER_TOOL")]]);
});

it("retains the existing join policy for a visible private post", async () => {
  const entered = gate();
  const release = gate();
  const f = await fixture({
    stream: async (_request, index) => {
      if (index === 0) {
        entered.resolve();
        await release.promise;
      }
      return say("VISIBLE_PRIVATE_REPLY");
    },
  });
  cleanup.unshift(async () => {
    release.resolve();
  });
  const original = await f.runtime.post(f.input("VISIBLE_PRIVATE_POST"));
  await entered.promise;
  const joined = await f.runtime.handle(f.input("NORMAL_USER_JOIN"));
  expect(joined.kind).toBe("join");
  expect(f.requests[0]!.options.abortSignal?.aborted).toBe(false);
  release.resolve();
  if (original.kind !== "run") throw Error("expected run");
  await original.done;
  await f.runtime.wait();
  expect(new Set(f.requests.map((request) => request.turnId)).size).toBe(1);
  expect(f.requests).toHaveLength(2);
});

it("leaves background turns and FIFO positions intact while updating one queued user turn", async () => {
  const entered = gate();
  const release = gate();
  const f = await fixture({
    stream: async (_request, index) => {
      if (index === 0) {
        entered.resolve();
        await release.promise;
      }
      // The silent background posts end with finish; this test only checks FIFO order and prompts.
      return step(`FIFO_REPLY_${index}`, [{ name: "finish" }]);
    },
  });
  cleanup.unshift(async () => {
    release.resolve();
  });
  await f.runtime.post(f.event("BACKGROUND_FIRST"), { delivery: "silent" });
  await entered.promise;
  await f.runtime.post(f.event("BACKGROUND_SECOND"), { delivery: "silent" });
  const firstUser = await f.runtime.handle(f.input("QUEUED_USER_B"));
  await f.runtime.post(f.event("BACKGROUND_LAST"), { delivery: "silent" });
  expect((await f.runtime.handle(f.input("QUEUED_USER_C"))).kind).toBe("join");
  expect(f.requests[0]!.options.abortSignal?.aborted).toBe(false);
  release.resolve();
  if (firstUser.kind !== "run") throw Error("expected queued run");
  await firstUser.done;
  await f.runtime.wait();
  expect(f.finished.map((result) => result.status)).toEqual(["done", "done", "done", "done"]);
  expect(f.requests).toHaveLength(4);
  expect(JSON.stringify(f.requests[1]!.options.prompt)).toContain("BACKGROUND_SECOND");
  expect(currentBodies(promptTexts(f.requests[2]!.options.prompt))).toEqual(["QUEUED_USER_C"]);
  expect(JSON.stringify(f.requests[3]!.options.prompt)).toContain("BACKGROUND_LAST");
});

it("does not interrupt an admitted group turn for a Will wait message", async () => {
  const entered = gate();
  const release = gate();
  let decision = 0;
  const f = await fixture({
    platform: "test",
    group: true,
    will: { decide: () => (++decision === 1 ? "trigger" : "wait") },
    stream: async () => {
      entered.resolve();
      await release.promise;
      return step(undefined, [{ name: "finish" }]);
    },
  });
  cleanup.unshift(async () => {
    release.resolve();
  });
  const first = await f.runtime.handle(f.input("GROUP_ADMITTED"));
  await entered.promise;
  expect((await f.runtime.handle(f.input("GROUP_WAIT"))).kind).toBe("wait");
  expect(f.requests[0]!.options.abortSignal?.aborted).toBe(false);
  release.resolve();
  if (first.kind !== "run") throw Error("expected run");
  await first.done;
  await f.runtime.wait();
  expect(f.finished[0]!.status).toBe("done");
});

it("never holds a written reply for a batch still held back, and answers that batch in the next turn", async () => {
  const entered = gate();
  const release = gate();
  const pending: MessageBatchInput[] = [];
  let flush!: (inputs: readonly MessageBatchInput[]) => Promise<void>;
  const f = await fixture({
    stream: async (_request, index) => {
      if (index === 0) {
        entered.resolve();
        await release.promise;
      }
      return say(`BATCH_REPLY_${index}`);
    },
    batch: {
      priority: 0,
      match: () => true,
      setup(_context, _callback, extension) {
        flush = extension!.flushInputs;
        return { enqueue: (input) => pending.push(input) > 0 };
      },
    },
  });
  cleanup.unshift(async () => {
    release.resolve();
  });
  const records: LogRecord[] = [];
  configureLogging({ sink: (record) => records.push(record) });
  const batches = () =>
    records.filter((record) => record.event === "runtime.message_batch_request").map(({ inputCount, route, turnId }) => ({ inputCount, route, turnId }));
  await f.runtime.handle(f.input("BATCH_A"));
  await flush(pending.splice(0));
  await entered.promise;
  await f.runtime.handle(f.input("BATCH_B"));
  release.resolve();
  await vi.waitFor(() => expect(f.finished).toHaveLength(1));
  expect(f.createMessage.mock.calls.map(([, content]) => content)).toEqual([[textPart("BATCH_REPLY_0")]]);
  await f.runtime.handle(f.input("BATCH_C"));
  await flush(pending.splice(0));
  await f.runtime.wait();
  const [first, second] = f.requests.map((request) => request.turnId);
  expect(second).not.toBe(first);
  expect(batches()).toEqual([
    { inputCount: 1, route: "run", turnId: first },
    { inputCount: 2, route: "run", turnId: second },
  ]);
  expect(f.createMessage.mock.calls.map(([, content]) => content)).toEqual([[textPart("BATCH_REPLY_0")], [textPart("BATCH_REPLY_1")]]);
});

it("lets a turn that goes on after its reply take the batch still held back, so everything that arrived gets one answer", async () => {
  const entered = gate();
  const release = gate();
  const pending: MessageBatchInput[] = [];
  let flush!: (inputs: readonly MessageBatchInput[]) => Promise<void>;
  const f = await fixture({
    stream: async (_request, index) => {
      if (index === 0) {
        entered.resolve();
        await release.promise;
      }
      return say(`HELD_REPLY_${index}`);
    },
    batch: {
      priority: 0,
      match: () => true,
      setup(_context, _callback, extension) {
        flush = extension!.flushInputs;
        return { enqueue: (input) => pending.push(input) > 0, release: () => flush(pending.splice(0)) };
      },
    },
  });
  cleanup.unshift(async () => {
    release.resolve();
  });
  await f.runtime.handle(f.input("HELD_A"));
  await flush(pending.splice(0));
  await entered.promise;
  // Joins while the reply is being written, so the turn goes on after it.
  await f.runtime.handle(f.input("HELD_B"));
  await flush(pending.splice(0));
  // Still held when the reply goes out.
  await f.runtime.handle(f.input("HELD_C"));
  await f.runtime.handle(f.input("HELD_D"));
  release.resolve();
  await f.runtime.wait();
  expect(new Set(f.requests.map((request) => request.turnId)).size).toBe(1);
  expect(f.requests).toHaveLength(2);
  const prompt = JSON.stringify(f.requests[1]!.options.prompt);
  for (const text of ["HELD_REPLY_0", "HELD_B", "HELD_C", "HELD_D"]) expect(prompt).toContain(text);
  expect(f.createMessage.mock.calls.map(([, content]) => content)).toEqual([[textPart("HELD_REPLY_0")], [textPart("HELD_REPLY_1")]]);
});

/** A batch plugin that lets nothing through by itself, as debounce while messages keep coming. */
function heldBatch() {
  const pending: MessageBatchInput[] = [];
  let flush!: (inputs: readonly MessageBatchInput[]) => Promise<void>;
  const release = () => flush(pending.splice(0));
  const plugin: MessageBatchPlugin = {
    priority: 0,
    match: () => true,
    setup(_context, _callback, extension) {
      flush = extension!.flushInputs;
      return { enqueue: (input) => pending.push(input) > 0, release };
    },
  };
  return { plugin, release, pending };
}

it("shows the request after a tool what arrived while the tool ran, still held back or not", async () => {
  const entered = gate();
  const release = gate();
  const batch = heldBatch();
  const f = await fixture({
    stream: (_request, index) => (index === 0 ? step(undefined, [{ name: "lookup" }]) : say("AFTER_TOOL")),
    batch: batch.plugin,
    plugin: {
      name: "slow-tool",
      tools: [
        {
          name: "lookup",
          capability: { platforms: ["web"], executionKind: "read" },
          inputSchema: jsonSchema({ type: "object" }),
          execute: async () => {
            entered.resolve();
            await release.promise;
            return { found: true };
          },
        },
      ],
    },
  });
  cleanup.unshift(async () => {
    release.resolve();
  });
  await f.runtime.handle(f.input("TOOL_HELD_A"));
  await batch.release();
  await entered.promise;
  await f.runtime.handle(f.input("TOOL_HELD_B"));
  release.resolve();
  await f.runtime.wait();
  expect(f.requests).toHaveLength(2);
  expect(currentBodies(promptTexts(f.requests[1]!.options.prompt))).toEqual(["TOOL_HELD_B"]);
  expect(f.createMessage.mock.calls.map(([, content]) => content)).toEqual([[textPart("AFTER_TOOL")]]);
});

it("starts a queued turn with what arrived after it was queued, and leaves an idle chat's batch alone", async () => {
  const sending = gate();
  const release = gate();
  const batch = heldBatch();
  const f = await fixture({
    platform: "test",
    group: true,
    stream: (_request, index) => sayParts(`QUEUED_REPLY_${index}`),
    batch: batch.plugin,
    send: async () => {
      if (f.sendMessage.mock.calls.length === 1) {
        sending.resolve();
        await release.promise;
      }
      return [`sent-${f.sendMessage.mock.calls.length}`];
    },
  });
  cleanup.unshift(async () => {
    release.resolve();
  });
  await f.runtime.handle(f.input("QUEUED_A"));
  await batch.release();
  await sending.promise;
  // The reply is on its way: this one waits for the next turn, and one more is still held when that turn starts.
  await f.runtime.handle(f.input("QUEUED_B"));
  await batch.release();
  await f.runtime.handle(f.input("QUEUED_C"));
  release.resolve();
  await f.runtime.wait();
  expect(new Set(f.requests.map((request) => request.turnId)).size).toBe(2);
  expect(f.requests).toHaveLength(2);
  expect(currentBodies(promptTexts(f.requests[1]!.options.prompt))).toEqual(["QUEUED_C"]);
  expect(JSON.stringify(f.requests[1]!.options.prompt)).toContain("QUEUED_B");
  expect(f.sendMessage).toHaveBeenCalledTimes(2);
  // Nothing waits behind this turn: a new batch stays held until its plugin lets it through.
  await f.runtime.handle(f.input("QUEUED_D"));
  await f.runtime.wait();
  expect(batch.pending).toHaveLength(1);
});
