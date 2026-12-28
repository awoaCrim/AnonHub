import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { convertArrayToReadableStream } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

import type { ChannelContext } from "../src/channels/index.js";
import { YesImBotCore } from "../src/core.js";
import { Tasks, type TaskHost } from "../src/tasks/manager.js";
import { MAX_AUTO_RESUMES, TaskStore, type TaskRecord } from "../src/tasks/store.js";
import { MockLanguageModelV3 } from "./helpers/code-mode.js";
import { TestEvents, testAccount } from "./helpers/index.js";
import { waitForTask } from "./helpers/wait.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function directory() {
  const path = await mkdtemp(join(tmpdir(), "yesimbot-task-unknown-"));
  directories.push(path);
  return path;
}

const input = { key: "turn:call", channel: "channel-a", session: "first.jsonl", kind: "task" as const, instruction: "检查服务器上报" };

function reportStream(id: string) {
  return {
    stream: convertArrayToReadableStream([
      { type: "stream-start" as const, warnings: [] },
      { type: "tool-call" as const, toolCallId: id, toolName: "task_report", input: JSON.stringify({ status: "succeeded", result: "核实过，做完了。" }) },
      {
        type: "finish" as const,
        finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
      },
    ]),
  };
}

it("carries a task cut off by a process loss on by itself once the host is ready", async () => {
  const path = await directory();
  const store = new TaskStore(path);
  const running = (await store.create(input)).record;
  const queued = (await store.create({ ...input, key: "queued" })).record;
  await store.update(running.id, (row) => {
    row.status = "running";
    row.interruptions = 1;
  });
  const requests: string[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      requests.push(JSON.stringify(options.prompt));
      return reportStream(`report-${requests.length}`);
    },
  });
  const notify = vi.fn(async (_record: TaskRecord) => "delivered" as const);
  const manager = new Tasks(path, { prepare: async () => ({ config: { model } }), notify, diagnostic: vi.fn(), changed: vi.fn() });
  await manager.start();
  // Nothing goes to the main conversation, and nothing runs before the host is ready.
  expect(await manager.store.get(running.id)).toMatchObject({ status: "queued", interruptions: 2 });
  expect(await manager.store.get(queued.id)).toMatchObject({ status: "queued" });
  expect(requests).toHaveLength(0);
  manager.resumeInterrupted();
  await waitForTask(async () => {
    for (const id of [running.id, queued.id]) expect(await manager.store.get(id)).toMatchObject({ status: "succeeded" });
  });
  const resumed = requests.filter((request) => request.includes("服务刚才重启"));
  expect(resumed).toHaveLength(1);
  // It got a step further: earlier losses no longer count against it.
  expect((await manager.store.get(running.id))?.interruptions).toBeUndefined();
  expect(notify.mock.calls.every(([record]) => record.status === "succeeded")).toBe(true);
  await manager.stop();
});

it("carries a task cut off by a host shutdown (a release) on after the restart, like a process loss", async () => {
  const path = await directory();
  const requests: string[] = [];
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  // The first run hangs mid-answer until the shutdown aborts it; after the restart it reports.
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      requests.push(JSON.stringify(options.prompt));
      if (requests.length > 1) return reportStream(`report-${requests.length}`);
      started();
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start" as const, warnings: [] });
            options.abortSignal?.addEventListener("abort", () => controller.error(options.abortSignal!.reason));
          },
        }),
      };
    },
  });
  const notify = vi.fn(async (_record: TaskRecord) => "delivered" as const);
  const host = { prepare: async () => ({ config: { model } }), notify, diagnostic: vi.fn(), changed: vi.fn() };
  const before = new Tasks(path, host);
  await before.start();
  const task = await before.create({ channel: input.channel, session: input.session }, input.kind, input.instruction, input.key);
  await running;
  await before.stop();
  // Nobody was told it failed; it was left running, so the next start takes it as cut off and queues it again.
  expect(notify).not.toHaveBeenCalled();
  const after = new Tasks(path, host);
  await after.start();
  expect(await after.store.get(task.id)).toMatchObject({ status: "queued", interruptions: 1 });
  after.resumeInterrupted();
  await waitForTask(async () => expect(await after.store.get(task.id)).toMatchObject({ status: "succeeded" }));
  expect(requests.filter((request) => request.includes("服务刚才重启"))).toHaveLength(1);
  await after.stop();
});

it("hands a task cut off too often in a row to the main conversation once, without running it again", async () => {
  const path = await directory();
  const store = new TaskStore(path);
  const running = (await store.create(input)).record;
  const queued = (await store.create({ ...input, key: "queued" })).record;
  await store.update(running.id, (row) => {
    row.status = "running";
    row.interruptions = MAX_AUTO_RESUMES;
  });
  await store.update(queued.id, (row) => {
    row.status = "running";
    row.interruptions = MAX_AUTO_RESUMES;
  });
  const notify = vi.fn(async (_record: TaskRecord) => "delivered" as const),
    prepare = vi.fn();
  const manager = new Tasks(path, { prepare, notify, diagnostic: vi.fn(), changed: vi.fn() });
  await manager.start();
  await waitForTask(async () => {
    for (const id of [running.id, queued.id]) expect(await manager.store.get(id)).toMatchObject({ status: "unknown", notification: "delivered" });
  });
  expect(notify.mock.calls.map(([record]) => record.id).sort()).toEqual([running.id, queued.id].sort());
  expect(notify.mock.calls[0]?.[0]).toMatchObject({ status: "unknown", result: "进程中断，执行结果需要核实；未自动重新执行。" });
  expect(prepare).not.toHaveBeenCalled();
  await manager.stop();
  const restarted = new Tasks(path, { prepare, notify, diagnostic: vi.fn(), changed: vi.fn() });
  await restarted.start();
  expect(notify).toHaveBeenCalledTimes(2);
  await restarted.stop();
});

it("tells the main conversation to check an unknown result itself rather than ask the user", async () => {
  const path = await directory();
  const manager = new Tasks(path, { prepare: vi.fn(), notify: vi.fn(), diagnostic: vi.fn(), changed: vi.fn() });
  const prompt = await manager.plugin({ channel: "channel-a", session: "first.jsonl" }).appendSystemPrompt?.({} as never);
  expect(prompt).not.toContain("结果未知时不要重做，并告诉用户");

  await writeFile(join(path, "models.json"), "{}");
  const scope: ChannelContext = { type: "direct", platform: "test", channelId: "channel", selfId: "bot", userId: "user" };
  const service = new YesImBotCore({
    baseDir: path,
    config: { basePath: path, chatModel: "test:model" },
    events: new TestEvents(),
    account: () => testAccount(scope.platform, scope.selfId),
    accounts: () => [],
  });
  const internal = service as unknown as { channels: { storedContext: unknown; resolve: unknown }; messenger: { postAndReport: unknown } };
  internal.channels.storedContext = vi.fn(async () => scope);
  internal.channels.resolve = vi.fn(async () => ({ conversation: { currentSessionId: () => "session" } }));
  const postAndReport = vi.fn(async (_event: { text: string }) => ({ kind: "run", outcome: { delivered: true } }));
  internal.messenger.postAndReport = postAndReport;
  const host = (service.tasks as unknown as { host: TaskHost }).host;
  const record: TaskRecord = {
    id: "11111111-1111-4111-8111-111111111111",
    channel: "channel",
    session: "session.jsonl",
    key: "unknown",
    kind: "task",
    instruction: "重启上报服务",
    status: "unknown",
    result: "服务中断，需要核实已执行操作。",
    createdAt: 0,
    updatedAt: 0,
  };
  try {
    expect(await host.notify(record)).toBe("delivered");
    const text = postAndReport.mock.calls[0]?.[0].text ?? "";
    expect(text).toContain("服务中断，需要核实已执行操作。");
    expect(text).toContain("由你自己核实，不要让用户去核实");
    expect(text).not.toContain("不要重做，并告诉用户");
    // What came after the run began is to be read against its report, for a schedule's as well.
    expect(text).toContain("开始做，之后对话里说过的、别的任务做到的，报告可能没算上");
    expect(text).not.toContain("还没做完的任务");
    const { record: other } = await service.tasks.store.create({
      key: "other",
      channel: "channel",
      session: "session.jsonl",
      kind: "task",
      instruction: "加上订阅",
    });
    await host.notify({ ...record, status: "failed" });
    expect(postAndReport.mock.calls.at(-1)?.[0].text).toContain(`这个对话还没做完的任务：${other.id}（queued）加上订阅。`);
    await host.notify({ ...record, kind: "schedule", status: "failed" });
    expect(postAndReport.mock.calls.at(-1)?.[0].text).toContain("加上订阅");
    postAndReport.mockClear();
    await host.notify(record);
    // A result carries no senders: nothing is checked against them.
    const source = { platform: "test", selfId: "bot", channelId: "channel", kind: "direct" as const, actorIds: ["user"], messageIds: ["m"] };
    expect(await host.notify({ ...record, source })).toBe("delivered");
    expect(postAndReport.mock.calls[1]?.[0]).toMatchObject({ eventType: "task.result" });
    expect(postAndReport.mock.calls[1]?.[0]).not.toHaveProperty("actors");
  } finally {
    await service.tasks.stop();
  }
});

it("writes nothing after stop: a result answered later stays claimed", async () => {
  const path = await directory();
  const store = new TaskStore(path);
  const { record } = await store.create(input);
  await store.update(record.id, (row) => {
    row.status = "running";
    row.interruptions = MAX_AUTO_RESUMES;
  });
  let answer: (status: "delivered") => void = () => {};
  const notify = vi.fn(() => new Promise<"delivered">((resolve) => (answer = resolve)));
  const manager = new Tasks(path, { prepare: vi.fn(), notify, diagnostic: vi.fn(), changed: vi.fn() });
  await manager.start();
  await waitForTask(() => expect(notify).toHaveBeenCalled());
  await manager.stop();
  answer("delivered");
  await new Promise((resolve) => setTimeout(resolve, 20));
  await expect(manager.store.update(record.id, () => {})).rejects.toMatchObject({ code: "task_service_stopping" });
  expect(await new TaskStore(path).get(record.id)).toMatchObject({ notification: "unknown" });
});
