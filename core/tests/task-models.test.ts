import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createFileToolJournal, type AgentTool } from "@yesimbot/agent-runtime";
import { APICallError } from "ai";
import { MockLanguageModelV3, convertArrayToReadableStream } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod/v4";

import type { ChannelContext } from "../src/channels/context.js";
import { YesImBotCore } from "../src/core.js";
import { modelStates, Tasks, type TaskHost } from "../src/tasks/manager.js";
import { selectTaskModel, taskModelChoices } from "../src/tasks/models.js";
import { TaskStore, type TaskRecord } from "../src/tasks/store.js";
import { TestEvents, testAccount } from "./helpers/index.js";
import { waitForTask } from "./helpers/wait.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
async function directory() {
  const value = await mkdtemp(join(tmpdir(), "yesimbot-task-models-"));
  directories.push(value);
  return value;
}
const origin = { channel: "channel", session: "session.jsonl" };
const scope: ChannelContext = { type: "direct", platform: "test", channelId: "channel", selfId: "bot", userId: "user" };
function reportingModel(onRequest: () => void = () => {}) {
  return new MockLanguageModelV3({
    doStream: async () => {
      onRequest();
      return {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "tool-call", toolCallId: "report", toolName: "task_report", input: JSON.stringify({ status: "failed", result: "needs next instruction" }) },
          {
            type: "finish",
            finishReason: { unified: "tool-calls", raw: "tool-calls" },
            usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          },
        ]),
      };
    },
  });
}

describe("background-task model policy", () => {
  it("uses ordered configured refs, otherwise the effective current model, without mutating either", () => {
    const configured = ["provider:second", "provider:first"];
    const choices = taskModelChoices(configured, "provider:current");
    expect(selectTaskModel(choices)).toBe("provider:second");
    expect(selectTaskModel(choices, "provider:first")).toBe("provider:first");
    choices.reverse();
    expect(configured).toEqual(["provider:second", "provider:first"]);
    for (const empty of [undefined, []]) expect(taskModelChoices(empty, "provider:current")).toEqual(["provider:current"]);
    expect(() => selectTaskModel(configured, "provider:current")).toThrow("task_model_not_allowed");
    expect(() => selectTaskModel(configured, undefined, ["provider:first"])).toThrow("task_model_unavailable");
    expect(() => selectTaskModel([])).toThrow("task_model_unavailable");
  });

  it("pins defaults and explicit models through actual worker requests and continuation", async () => {
    const path = await directory();
    let allowed = ["p:first", "p:second"];
    const requests: string[] = [];
    const models = { "p:first": reportingModel(() => requests.push("p:first")), "p:second": reportingModel(() => requests.push("p:second")) };
    const manager = new Tasks(path, {
      modelChoices: () => allowed,
      prepare: async (record) => ({ config: { model: models[selectTaskModel(allowed, record.modelRef, Object.keys(models)) as keyof typeof models] } }),
      notify: async () => "delivered",
      diagnostic: vi.fn(),
      changed() {},
    });
    await manager.start();
    try {
      const first = await manager.create(origin, "content", "first", "first");
      const second = await manager.create(origin, "content", "second", "second", [], { model: "p:second" });
      // The two run side by side; their requests come in either order.
      await waitForTask(async () => expect((await manager.store.list()).map((task) => task.notification)).toEqual(["delivered", "delivered"]));
      expect(first.modelRef).toBe("p:first");
      expect(second.modelRef).toBe("p:second");
      expect([...requests].sort()).toEqual(["p:first", "p:second"]);
      await expect(manager.create(origin, "content", "not allowed", "invalid", [], { model: "p:other" })).rejects.toThrow("task_model_not_allowed");
      expect(await manager.store.list()).toHaveLength(2);
      allowed = ["p:first"];
      await manager.update(second.id, "continue");
      await waitForTask(async () => expect((await manager.store.get(second.id))?.notification).toBe("delivered"));
      expect((await manager.store.get(second.id))?.status).toBe("failed");
      expect((await manager.store.get(second.id))?.modelRef).toBe("p:second");
      expect((await manager.store.get(second.id))?.result).toContain("可用列表");
      expect([...requests].sort()).toEqual(["p:first", "p:second"]);
      expect((await new TaskStore(path).get(second.id))?.modelRef).toBe("p:second");
    } finally {
      await manager.stop();
    }
  });

  // User, 2026-12-20: the main bot chooses among the models by itself.
  it("shows the main bot what each model is and how it last ended a run", async () => {
    const path = await directory();
    const refusing = new MockLanguageModelV3({
      doStream: async () => {
        throw new APICallError({
          message: "x",
          url: "https://model.invalid",
          requestBodyValues: {},
          statusCode: 400,
          data: { error: { message: "今日暂不支持发送图片，请用文字描述后重试。" } },
        });
      },
    });
    const models = { "p:first": refusing, "p:second": reportingModel() };
    const manager = new Tasks(path, {
      modelChoices: () => ["p:first", "p:second"],
      modelProfiles: () => ({ "p:first": "能看图，上下文 200K；推理强，额度少", "p:second": "不能看图；便宜快" }),
      modelRetries: () => 0,
      prepare: async (record) => ({ config: { model: models[record.modelRef as keyof typeof models] } }),
      notify: async () => "delivered",
      diagnostic: vi.fn(),
      changed() {},
    });
    await manager.start();
    try {
      const plugin = manager.plugin(origin);
      const create = plugin.tools!.find((tool) => tool.name === "task_create")!;
      expect(JSON.stringify(z.toJSONSchema(create.inputSchema as z.ZodType))).toContain("p:first：能看图，上下文 200K；推理强，额度少");
      await manager.create(origin, "content", "看图", "first", [], { model: "p:first" });
      await manager.create(origin, "content", "查资料", "second", [], { model: "p:second" });
      await waitForTask(async () => expect((await manager.store.list()).map((task) => task.notification)).toEqual(["delivered", "delivered"]));
      const status = plugin.tools!.find((tool) => tool.name === "task_status")!;
      const overview = (await status.execute({}, {} as never)) as { models: Record<string, string>[] };
      expect(overview.models[0]).toMatchObject({ model: "p:first", failure: expect.stringContaining("今日暂不支持发送图片") });
      expect(overview.models[0]).toHaveProperty("failedAt");
      expect(overview.models[1]).toMatchObject({ model: "p:second" });
      expect(overview.models[1]).toHaveProperty("workedAt");
    } finally {
      await manager.stop();
    }
  });

  it("keeps legacy hosts and old stored tasks without a modelRef compatible", async () => {
    const path = await directory();
    const manager = new Tasks(path, {
      prepare: async () => ({ config: { model: reportingModel() } }),
      notify: async () => "delivered",
      diagnostic() {},
      changed() {},
    });
    await manager.start();
    try {
      const record = await manager.create(origin, "content", "legacy host", "legacy");
      await waitForTask(async () => expect((await manager.store.get(record.id))?.notification).toBe("delivered"));
      expect((await manager.store.get(record.id))?.status).toBe("failed");
      expect(record).not.toHaveProperty("modelRef");
      expect((await new TaskStore(path).get(record.id))?.modelRef).toBeUndefined();
    } finally {
      await manager.stop();
    }
  });

  it("returns the existing keyed record unchanged after its model is removed", async () => {
    const path = await directory();
    const prepare = vi.fn();
    const manager = new Tasks(path, { modelChoices: () => ["p:new"], prepare, notify: async () => "delivered", diagnostic() {}, changed() {} });
    const { record } = await manager.store.create({ ...origin, kind: "task", key: "same", instruction: "original", modelRef: "p:old" });
    await manager.store.update(record.id, (row) => {
      row.status = "failed";
    });
    const existing = await manager.store.get(record.id);
    expect(await manager.create(origin, "computer", "replacement", "same", [], { model: "p:other" })).toEqual(existing);
    expect(await manager.store.list()).toHaveLength(1);
    expect(prepare).not.toHaveBeenCalled();
    await manager.stop();
  });

  it("pins a legacy task on its first resumed worker request and validates before later updates", async () => {
    const path = await directory();
    let choices = ["p:first"];
    const requests = vi.fn();
    const manager = new Tasks(path, {
      modelChoices: () => choices,
      validateModel: (record) => {
        selectTaskModel(choices, record.modelRef);
      },
      prepare: async (record) => ({ modelRef: selectTaskModel(choices, record.modelRef), config: { model: reportingModel(requests) } }),
      notify: async () => "delivered",
      diagnostic() {},
      changed() {},
    });
    const { record } = await manager.store.create({ ...origin, kind: "task", key: "legacy", instruction: "old task" });
    await manager.store.update(record.id, (row) => {
      row.status = "failed";
    });
    await manager.start();
    try {
      await manager.update(record.id, "resume");
      await waitForTask(async () => expect((await manager.store.get(record.id))?.notification).toBe("delivered"));
      expect((await manager.store.get(record.id))?.modelRef).toBe("p:first");
      expect(requests).toHaveBeenCalledTimes(1);
      choices = ["p:second"];
      const before = await manager.store.get(record.id);
      await expect(manager.update(record.id, "must not mutate")).rejects.toThrow("task_model_not_allowed");
      expect(await manager.store.get(record.id)).toEqual(before);
      expect(requests).toHaveBeenCalledTimes(1);
    } finally {
      await manager.stop();
    }
  });

  it("journals model validation as not_started but retains unknown after a store write fails", async () => {
    const path = await directory();
    let choices = ["p:first", "p:second"];
    const manager = new Tasks(path, {
      modelChoices: () => choices,
      validateModel: (record) => {
        selectTaskModel(choices, record.modelRef);
      },
      prepare: vi.fn(),
      notify: async () => "delivered",
      diagnostic() {},
      changed() {},
    });
    await manager.start();
    const tools = manager.plugin(origin).tools as AgentTool[];
    const journal = createFileToolJournal(join(path, "validation-journal"));
    const invoke = (name: string, input: unknown, id: string) => {
      const tool = tools.find((item) => item.name === name)!;
      const call = { turnId: "turn", toolCallId: id, toolName: name, input };
      return journal.execute(call, async () => tool.execute(input, { ...call, messages: [] } as never));
    };
    try {
      for (const name of ["资料"]) await manager.agents.save(name, { duty: "测试", tools: ["computer_exec"], computer: "test-computer" });
      choices = ["p:first"];
      const rejected = await invoke(
        "task_create",
        { sessionTitle: "工作", agent: "资料", timeLimitMinutes: 30, instruction: "invalid", model: "p:second" },
        "invalid",
      );
      expect(rejected).toMatchObject({ ok: false, executionStatus: "not_started", changed: false, error: { code: "task_model_not_allowed" } });
      expect(
        await invoke("task_create", { sessionTitle: "工作", agent: "资料", timeLimitMinutes: 30, instruction: "invalid", model: "p:second" }, "invalid"),
      ).toEqual(rejected);
      expect(await manager.store.list()).toHaveLength(0);

      const { record } = await manager.store.create({ ...origin, kind: "task", key: "stopped", instruction: "keep", modelRef: "p:second" });
      await manager.store.update(record.id, (row) => {
        row.status = "failed";
      });
      const before = await manager.store.get(record.id);
      expect(await invoke("task_control", { id: record.id, action: "update", instruction: "must not append" }, "update")).toMatchObject({
        executionStatus: "not_started",
        changed: false,
      });
      expect(await manager.store.get(record.id)).toEqual(before);

      const create = manager.store.create.bind(manager.store);
      vi.spyOn(manager.store, "create").mockImplementationOnce(async (input) => {
        await create(input);
        throw new Error("failure after write");
      });
      const unknown = await invoke(
        "task_create",
        { sessionTitle: "工作", agent: "资料", timeLimitMinutes: 30, instruction: "written", model: "p:first" },
        "written",
      );
      expect(unknown).toMatchObject({ code: "execution_unknown", executionStatus: "unknown" });
      expect((await manager.store.list()).find((item) => item.key === "turn:written")?.modelRef).toBe("p:first");
      expect(
        await invoke("task_create", { sessionTitle: "工作", agent: "资料", timeLimitMinutes: 30, instruction: "written", model: "p:first" }, "written"),
      ).toMatchObject({
        code: "execution_unknown",
      });
    } finally {
      await manager.stop();
    }
  });
});

async function serviceFixture(taskModels?: string[], auxiliaryModel?: string, settings: Record<string, unknown> = {}) {
  const path = await directory();
  const service = new YesImBotCore({
    baseDir: path,
    config: { basePath: path, chatModel: "test:main", ...(taskModels ? { taskModels } : {}), ...(auxiliaryModel ? { auxiliaryModel } : {}), ...settings },
    events: new TestEvents(),
    account: () => testAccount(scope.platform, scope.selfId),
    accounts: () => [],
  });
  const models = ["main", "alternate", "worker", "cheap", "plain"].map((id) => ({
    id,
    toolCall: id !== "plain",
    ...(id === "plain" ? { reasoning: false } : { reasoning: true, thinkingLevel: "high" as const }),
  }));
  /** What the latest model was made with. */
  const asked: { thinkingLevel?: string; temperature?: number } = {};
  const unregister = service.model.register({
    id: "test",
    capabilities: { chat: true, embedding: false },
    chatModels: () => models,
    embeddingModels: () => [],
    chat: (_id, entry) => {
      asked.thinkingLevel = entry?.thinkingLevel;
      asked.temperature = entry?.temperature;
      return reportingModel();
    },
  });
  const channel = { conversation: { currentSessionId: () => "session" }, resources: { imageInput: false, listReaders: () => [] } };
  const internal = service as unknown as { channels: { storedContext: unknown; resolve: unknown } };
  internal.channels.storedContext = vi.fn(async () => scope);
  internal.channels.resolve = vi.fn(async () => channel);
  const host = (service.tasks as unknown as { host: TaskHost }).host;
  const record: TaskRecord = {
    ...origin,
    id: "11111111-1111-4111-8111-111111111111",
    key: "call",
    kind: "task",
    instruction: "work",
    status: "queued",
    createdAt: 0,
    updatedAt: 0,
  };
  return { service, host, record, unregister, asked };
}

describe("Core worker model dispatch", () => {
  it("follows the registered conversation override and ignores a stale override exactly as the main bot does", async () => {
    const { service, host, record } = await serviceFixture();
    await service.overrides.set(scope, { chatModel: "test:alternate" });
    expect(host.modelChoices!({ ...origin, scope })).toEqual(["test:alternate"]);
    const first = await host.prepare({ ...record, modelRef: "test:alternate" }, new AbortController().signal);
    expect((first.config.model as { modelId: string }).modelId).toBe("alternate");
    await first.release?.();
    await service.overrides.set(scope, { chatModel: "test:removed" });
    expect(host.modelChoices!({ ...origin, scope })).toEqual(["test:main"]);
    const legacy = await host.prepare(record, new AbortController().signal);
    expect((legacy.config.model as { modelId: string }).modelId).toBe("main");
    await legacy.release?.();
    await expect(host.prepare({ ...record, modelRef: "test:alternate" }, new AbortController().signal)).rejects.toThrow("task_model_not_allowed");
  });

  it("uses configured workers independently of the chat model, and rejects a missing pinned route before plugin setup", async () => {
    const { service, host, record, unregister } = await serviceFixture(["test:worker", "test:alternate"]);
    const setup = vi.fn(async () => null);
    service.agent.use({ setup });
    expect(host.modelChoices!({ ...origin, scope })).toEqual(["test:worker", "test:alternate"]);
    const configured = await host.prepare(record, new AbortController().signal);
    expect((configured.config.model as { modelId: string }).modelId).toBe("worker");
    await configured.release?.();
    const explicit = await host.prepare({ ...record, modelRef: "test:alternate" }, new AbortController().signal);
    expect((explicit.config.model as { modelId: string }).modelId).toBe("alternate");
    await explicit.release?.();
    const count = setup.mock.calls.length;
    unregister();
    await expect(host.prepare({ ...record, modelRef: "test:worker" }, new AbortController().signal)).rejects.toThrow("task_model_unavailable");
    expect(setup).toHaveBeenCalledTimes(count);
  });

  it("runs a heartbeat on the auxiliary model, which no other work may take", async () => {
    const { host, record } = await serviceFixture(["test:worker"], "test:cheap");
    expect(host.heartbeatModel!({ ...origin, scope })).toBe("test:cheap");
    const setup = await host.prepare({ ...record, kind: "schedule", heartbeat: true, modelRef: "test:cheap" }, new AbortController().signal);
    expect((setup.config.model as { modelId: string }).modelId).toBe("cheap");
    await setup.release?.();
    await expect(host.prepare({ ...record, modelRef: "test:cheap" }, new AbortController().signal)).rejects.toThrow("task_model_not_allowed");
  });

  it.each([
    ["a heartbeat, by default", {}, { kind: "schedule", heartbeat: true }, "low"],
    ["a heartbeat, as set", { heartbeat: { thinkingLevel: "minimal" } }, { kind: "schedule", heartbeat: true }, "minimal"],
    ["a heartbeat that follows its model", { heartbeat: { thinkingLevel: "" } }, { kind: "schedule", heartbeat: true }, "high"],
    ["a scheduled task, by default", {}, { kind: "schedule" }, "high"],
    ["a scheduled task, as set", { schedules: { thinkingLevel: "medium" } }, { kind: "schedule" }, "medium"],
    ["delegated work", { schedules: { thinkingLevel: "medium" } }, { kind: "task" }, "high"],
  ] as const)("sets how much %s thinks", async (_name, settings, work, level) => {
    const { host, record, asked } = await serviceFixture(["test:worker"], undefined, settings);
    const setup = await host.prepare({ ...record, ...work, modelRef: "test:worker" }, new AbortController().signal);
    expect(asked.thinkingLevel).toBe(level);
    await setup.release?.();
  });

  it("writes a heartbeat and a 子 bot's work at their own temperature, the bot's before the heartbeat's", async () => {
    const { service, host, record, asked } = await serviceFixture(["test:worker"], undefined, { heartbeat: { temperature: 0.4 } });
    await service.tasks.saveAgent("ops", { duty: "服务器", model: "test:worker", temperature: 0 });
    const at = async (work: Partial<TaskRecord>) => {
      await (await host.prepare({ ...record, ...work, modelRef: "test:worker" }, new AbortController().signal)).release?.();
      return asked.temperature;
    };
    expect(await at({ kind: "schedule", heartbeat: true })).toBe(0.4);
    expect(await at({ kind: "schedule", heartbeat: true, agent: "ops" })).toBe(0);
    expect(await at({ agent: "ops" })).toBe(0);
    expect(await at({ kind: "schedule" })).toBeUndefined();
    await service.tasks.saveAgent("ops", { temperature: null });
    expect(await at({ agent: "ops" })).toBeUndefined();
    await service.tasks.stop();
  });

  it("asks a model without reasoning for no thinking level", async () => {
    const { host, record, asked } = await serviceFixture(["test:plain"]);
    const setup = await host.prepare({ ...record, kind: "schedule", heartbeat: true, modelRef: "test:plain" }, new AbortController().signal);
    expect(asked.thinkingLevel).toBeUndefined();
    await setup.release?.();
  });

  it("changes how much heartbeats think without a restart", async () => {
    const { service, host, record, asked } = await serviceFixture(["test:worker"]);
    await service.reconfigure({ chatModel: "test:main", taskModels: ["test:worker"], heartbeat: { thinkingLevel: "medium" } });
    const setup = await host.prepare({ ...record, kind: "schedule", heartbeat: true, modelRef: "test:worker" }, new AbortController().signal);
    expect(asked.thinkingLevel).toBe("medium");
    await setup.release?.();
  });

  it.each([undefined, "test:removed", "gone:model", "test:plain"])("has no heartbeat model when the auxiliary one is %s", async (auxiliaryModel) => {
    const { host } = await serviceFixture(["test:worker"], auxiliaryModel);
    expect(host.heartbeatModel!({ ...origin, scope })).toBeUndefined();
  });

  it("does not share model choices between instances", async () => {
    const first = await serviceFixture(["test:worker"]),
      second = await serviceFixture(["test:alternate"]);
    expect(first.host.modelChoices!({ ...origin, scope })).toEqual(["test:worker"]);
    expect(second.host.modelChoices!({ ...origin, scope })).toEqual(["test:alternate"]);
    await expect(first.host.prepare({ ...first.record, modelRef: "test:alternate" }, new AbortController().signal)).rejects.toThrow("task_model_not_allowed");
  });

  it("rejects an unavailable configured default before task creation instead of switching to the chat model", async () => {
    const { service } = await serviceFixture(["test:removed", "test:worker"]);
    await expect(service.tasks.create({ ...origin, scope }, "content", "work", "missing")).rejects.toThrow("task_model_unavailable");
    expect(await service.tasks.store.list()).toHaveLength(0);
    await service.tasks.stop();
  });
});

// User, 2026-12-20: what a model's quota does is learnt from its runs, not written into its note by hand.
it("counts a model's failures since it last worked and when it last came back from a used-up quota", () => {
  const hour = 3_600_000;
  const base = Date.UTC(2026, 11, 19, 12);
  const clock = { now: () => base + 30 * hour };
  const quota = { kind: "quota" as const, status: 403, said: "全站额度已用完，北京时间 0 点恢复" };
  const run = (hours: number, failure?: typeof quota) =>
    ({
      id: String(hours),
      modelRef: "p:a",
      status: failure ? "failed" : "succeeded",
      ranAt: base + hours * hour,
      ...(failure ? { modelFailure: failure } : {}),
    }) as TaskRecord;
  const [state] = modelStates([run(0), run(9, quota), run(10, quota), run(13), run(20, quota), run(21, quota), run(22, quota)], ["p:a"], clock);
  expect(state).toMatchObject({ model: "p:a", failuresInARow: 3, failure: expect.stringContaining("全站额度已用完") });
  expect(state).toHaveProperty("workedAt");
  expect(state).toHaveProperty("quotaRecovered");
  expect((state as { quotaRecovered: string }).quotaRecovered).toMatch(/起额度不足，.+恢复$/);
  expect(modelStates([run(0), run(1)], ["p:a"], clock)[0]).not.toHaveProperty("failuresInARow");
});

// Production 2026-12-21: the main bot switched back and forth between two models answering 503, whose runs it cancelled.
it("counts a run the model failed while it waits for the model or after it was cancelled, but not a cancelled run without a failure", () => {
  const minute = 60_000;
  const base = Date.UTC(2026, 11, 21, 6);
  const clock = { now: () => base + 60 * minute };
  const down = { kind: "unavailable" as const, status: 503 };
  const row = (id: string, status: TaskRecord["status"], at: number, failure?: typeof down, ended = status !== "running") =>
    ({
      id,
      modelRef: "p:a",
      status,
      updatedAt: base + at * minute,
      ...(ended ? { ranAt: base + at * minute } : {}),
      ...(failure ? { modelFailure: failure } : {}),
    }) as TaskRecord;
  const [state] = modelStates(
    [row("ok", "succeeded", 0), row("cancelled", "cancelled", 10, down), row("waiting", "running", 20, down), row("quiet", "cancelled", 30)],
    ["p:a"],
    clock,
  );
  expect(state).toMatchObject({ model: "p:a", failuresInARow: 2, failure: expect.stringContaining("[unavailable:503]") });
  expect(state).toHaveProperty("workedAt");
  // A run still going without a failure tells nothing yet.
  expect(modelStates([row("ok", "succeeded", 0), row("busy", "running", 5)], ["p:a"], clock)[0]).not.toHaveProperty("failedAt");
});
