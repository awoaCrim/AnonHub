import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { textPart } from "@yesimbot/contracts/parts";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

import type { WillEngine } from "../src/agents/will.js";
import { Channel } from "../src/channels/index.js";
import type { MessageBatchPlugin } from "../src/message-batches/index.js";
import type { MessageRecord } from "../src/messages/index.js";
import { Messenger } from "../src/messengers/index.js";
import { ChannelRuntime } from "../src/runtimes/channel.js";
import { unfinishedInputs } from "../src/runtimes/recovery.js";
import { currentBodies, defaultConfig, promptTexts, TestEvents } from "./helpers/index.js";
import { waitForTask } from "./helpers/wait.js";

// Production, 2026-12: every deploy restarted the host, and a message whose turn was queued, running or still held by
// the message batch got no answer at all.

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

let calls = 0;
function step(tools: { name: string; input?: object }[]) {
  const id = ++calls;
  const parts: LanguageModelV3StreamPart[] = [{ type: "stream-start", warnings: [] }];
  for (const [index, tool] of tools.entries())
    parts.push({ type: "tool-call", toolCallId: `call-${id}-${index}`, toolName: tool.name, input: JSON.stringify(tool.input ?? {}) });
  parts.push({
    type: "finish",
    finishReason: { unified: "tool-calls", raw: undefined },
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
  });
  return { stream: convertArrayToReadableStream(parts) };
}

const scope = { type: "guild" as const, platform: "test", selfId: "bot", channelId: "room", guildId: "room" };

async function conversation() {
  const root = await mkdtemp(join(tmpdir(), "yesimbot-restart-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** One process's runtime of the conversation kept at `root`. */
async function boot(
  root: string,
  options: {
    stream: (request: LanguageModelV3CallOptions) => ReturnType<typeof step> | Promise<ReturnType<typeof step>>;
    will?: WillEngine;
    batch?: MessageBatchPlugin;
  },
) {
  const channel = new Channel(scope, root);
  await channel.conversation.init();
  const requests: LanguageModelV3CallOptions[] = [];
  const model = new MockLanguageModelV3({
    async doStream(request) {
      requests.push(request);
      return options.stream(request);
    },
  });
  const sendMessage = vi.fn(async () => [`sent-${sendMessage.mock.calls.length}`]);
  const runtime = new ChannelRuntime(new TestEvents(), {
    channel,
    bot: { platform: "test", selfId: "bot", sendMessage } as never,
    model,
    will: options.will ?? { decide: () => "trigger" },
    config: defaultConfig({ basePath: root, modelRetries: 0, customInnerThought: false, pacing: { charactersPerSecond: 100, maxTotalDelayMs: 0 } }),
    readImagePolicy: { mode: "unavailable" },
    messageBatch: options.batch,
    plugins: [],
  });
  await runtime.init();
  cleanup.unshift(() => runtime.stop());
  return { runtime, channel, requests, sendMessage };
}

let inputs = 0;
function input(text: string): MessageRecord {
  return {
    platform: "test",
    selfId: "bot",
    timestamp: Date.now(),
    channel: { id: "room", type: 0 },
    user: { id: "member", name: "Member" },
    messageId: `input-${++inputs}`,
    parts: [textPart(text)],
  };
}

const send = (text: string) => step([{ name: "send_message", input: { done: false, parts: [{ kind: "text", text }] } }]);
const finish = () => step([{ name: "finish" }]);

it("answers a message whose turn a restart cut off, from the stored input, and leaves an answered one alone", async () => {
  const root = await conversation();
  const entered = gate();
  const first = await boot(root, {
    stream: async (request) => {
      entered.resolve();
      await new Promise((_resolve, reject) => request.abortSignal?.addEventListener("abort", () => reject(request.abortSignal!.reason)));
      return finish();
    },
  });
  await first.runtime.handle(input("CUT_OFF_QUESTION"));
  await entered.promise;
  await first.runtime.stop();

  let answered = false;
  const second = await boot(root, { stream: () => (answered ? finish() : ((answered = true), send("ANSWER"))) });
  await waitForTask(() => expect(second.sendMessage).toHaveBeenCalledOnce());
  await second.runtime.wait();
  expect(currentBodies(promptTexts(second.requests[0]!.prompt))).toEqual(["CUT_OFF_QUESTION"]);
  const stored = await second.channel.conversation.storage.read();
  expect(stored.filter((entry) => JSON.stringify(entry.data).includes("CUT_OFF_QUESTION"))).toHaveLength(1);
  expect(unfinishedInputs(stored)).toEqual({ unanswered: [], undecided: [], conversation: false });
  await second.runtime.stop();

  const third = await boot(root, { stream: () => send("AGAIN") });
  await third.runtime.wait();
  expect(third.requests).toHaveLength(0);
});

it("decides again on messages the message batch still held, and keeps what Will let pass", async () => {
  const root = await conversation();
  const held: MessageBatchPlugin = { setup: async () => ({ enqueue: () => true }) };
  const first = await boot(root, { stream: () => finish(), batch: held });
  await first.runtime.handle(input("HELD_QUESTION"));
  await first.runtime.stop();

  const decide = vi.fn(() => "wait" as const);
  const second = await boot(root, { stream: () => finish(), will: { decide } });
  expect(decide).toHaveBeenCalledOnce();
  expect(second.requests).toHaveLength(0);
  await second.runtime.stop();

  const again = vi.fn(() => "trigger" as const);
  const third = await boot(root, { stream: () => finish(), will: { decide: again } });
  await third.runtime.wait();
  expect(again).not.toHaveBeenCalled();
  expect(third.requests).toHaveLength(0);
});

// Production, 2026-12-21: a conversation kept from before the journal broke the read, and with it the runtime's start.
it("reads a conversation kept from before the journal", () => {
  const before = { id: "will", type: "event", timestamp: 1, data: { type: "will.decision", eventId: "m-1", decision: "trigger", id: "w", timestamp: 1 } };
  expect(unfinishedInputs([before as never])).toEqual({ unanswered: [], undecided: [], conversation: false });
});

it("does not answer again a turn that had begun its reply when the restart came", async () => {
  const root = await conversation();
  const sent = gate();
  let step2 = false;
  const first = await boot(root, {
    stream: async (request) => {
      if (!step2) {
        step2 = true;
        return send("PARTIAL");
      }
      sent.resolve();
      await new Promise((_resolve, reject) => request.abortSignal?.addEventListener("abort", () => reject(request.abortSignal!.reason)));
      return finish();
    },
  });
  await first.runtime.handle(input("ANSWERED_QUESTION"));
  await sent.promise;
  expect(first.sendMessage).toHaveBeenCalledOnce();
  await first.runtime.stop();

  const second = await boot(root, { stream: () => send("DUPLICATE") });
  await second.runtime.wait();
  expect(second.requests).toHaveLength(0);
});

// Production, 2026-12-21: a runtime that could not be made (its recovery failed on an older record) dropped the group
// message that asked for it; only a warning was left.
it("keeps an input whose runtime could not be made, and the next runtime there answers it", async () => {
  const root = await conversation();
  const channel = new Channel(scope, root);
  await channel.conversation.init();
  const messenger = new Messenger({
    allowedChannels: () => [{ platform: "test", channelId: "*" }] as never,
    channels: { start: async () => {}, resolve: async () => channel } as never,
    runtimes: { get: async () => Promise.reject(new Error("setup failed")) } as never,
    account: () => ({ platform: "test", selfId: "bot" }) as never,
    assignee: async () => "bot",
  });
  const record = input("KEPT_QUESTION");
  await messenger.accept({ context: scope, selfId: "bot", routeId: "r", translate: async () => record });
  expect(unfinishedInputs(await channel.conversation.storage.read()).undecided).toHaveLength(1);

  let answered = false;
  const next = await boot(root, { stream: () => (answered ? finish() : ((answered = true), send("ANSWER"))) });
  await waitForTask(() => expect(next.sendMessage).toHaveBeenCalledOnce());
  await next.runtime.wait();
  expect(currentBodies(promptTexts(next.requests[0]!.prompt))).toEqual(["KEPT_QUESTION"]);
  expect(unfinishedInputs(await next.channel.conversation.storage.read())).toEqual({ unanswered: [], undecided: [], conversation: false });
});

it("takes up again delivered news a restart found queued or cut off, with the conversation it belongs to", async () => {
  const root = await conversation();
  const news = (text: string) => ({
    platform: "test",
    selfId: "bot",
    timestamp: Date.now(),
    channel: { id: "room", type: 0 as const },
    eventType: "external.notification",
    text,
    historyNote: text,
  });
  const entered = gate();
  const first = await boot(root, {
    stream: async (request) => {
      entered.resolve();
      await new Promise((_resolve, reject) => request.abortSignal?.addEventListener("abort", () => reject(request.abortSignal!.reason)));
      return finish();
    },
  });
  await first.runtime.handle(input("EARLIER_QUESTION"));
  await entered.promise;
  const messenger = new Messenger({
    allowedChannels: () => [],
    channels: { resolve: async () => first.channel } as never,
    runtimes: { get: async () => first.runtime, stop: async () => {} } as never,
    account: () => ({ platform: "test", selfId: "bot" }) as never,
    assignee: async () => "bot",
  });
  // Resolves while the running turn still holds the queue.
  await messenger.deliver(news("NEWS_ARRIVED") as never);
  await first.runtime.stop();

  let answered = false;
  const second = await boot(root, { stream: () => (answered ? finish() : ((answered = true), send("ANSWER"))) });
  await waitForTask(() => expect(second.sendMessage).toHaveBeenCalledOnce());
  await second.runtime.wait();
  const seen = JSON.stringify(second.requests[0]!.prompt);
  expect(seen).toContain("NEWS_ARRIVED");
  expect(seen).toContain("EARLIER_QUESTION");
  expect(unfinishedInputs(await second.channel.conversation.storage.read())).toEqual({ unanswered: [], undecided: [], conversation: false });
});
