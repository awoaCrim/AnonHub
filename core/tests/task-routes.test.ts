import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { APICallError } from "ai";
import { MockLanguageModelV3, convertArrayToReadableStream } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ChannelContext } from "../src/channels/context.js";
import { YesImBotCore } from "../src/core.js";
import { Tasks, type TaskHost } from "../src/tasks/manager.js";
import { RouteCooldowns } from "../src/tasks/routes.js";
import type { TaskRecord } from "../src/tasks/store.js";
import { TestEvents, testAccount } from "./helpers/index.js";
import { waitForTask } from "./helpers/wait.js";

// User, 2026-12-17: a 子 bot's model can be a named route, like CLIProxyAPI's: its models in order, the first that
// works taking the work.
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
async function directory() {
  const value = await mkdtemp(join(tmpdir(), "yesimbot-task-routes-"));
  directories.push(value);
  return value;
}
const origin = { channel: "channel", session: "session.jsonl" };
const scope: ChannelContext = { type: "direct", platform: "test", channelId: "channel", selfId: "bot", userId: "user" };
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };

function reportingModel(onRequest: () => void = () => {}) {
  return new MockLanguageModelV3({
    doStream: async () => {
      onRequest();
      return {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          { type: "tool-call", toolCallId: "report", toolName: "task_report", input: JSON.stringify({ status: "succeeded", result: "做完了" }) },
          { type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage },
        ]),
      };
    },
  });
}

function failingModel(status: number, onRequest: () => void = () => {}) {
  return new MockLanguageModelV3({
    doStream: async () => {
      onRequest();
      throw new APICallError({ message: "busy", url: "https://model.invalid", requestBodyValues: {}, statusCode: status, isRetryable: false });
    },
  });
}

describe("route cooldowns", () => {
  it("takes the first model not resting, and the one back soonest when all are", () => {
    let now = 1000;
    const routes = new RouteCooldowns({ now: () => now });
    expect(routes.pick(["a", "b", "c"])).toBe("a");
    routes.cool("a", 60_000);
    expect(routes.pick(["a", "b", "c"])).toBe("b");
    routes.cool("b", 30_000);
    routes.cool("c", 90_000);
    expect(routes.pick(["a", "b", "c"])).toBe("b");
    expect(routes.pick(["a", "b", "c"], "a")).toBeUndefined();
    now += 60_000;
    expect(routes.pick(["a", "b", "c"])).toBe("a");
    expect(routes.pick(["a", "b", "c"], "a")).toBe("b");
  });
});

async function serviceFixture(cooldownSeconds?: number) {
  const path = await directory();
  const service = new YesImBotCore({
    baseDir: path,
    config: {
      basePath: path,
      chatModel: "test:main",
      taskModels: ["test:main"],
      taskRoutes: [{ name: "编码", models: ["test:first", "test:gone", "test:second"] }],
      ...(cooldownSeconds === undefined ? {} : { tasks: { routeCooldownSeconds: cooldownSeconds } }),
    },
    events: new TestEvents(),
    account: () => testAccount(scope.platform, scope.selfId),
  });
  const models = ["main", "first", "second"].map((id) => ({ id, toolCall: true }));
  service.model.register({
    id: "test",
    capabilities: { chat: true, embedding: false },
    chatModels: () => models,
    embeddingModels: () => [],
    chat: () => reportingModel(),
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
    modelRef: "编码",
  };
  const modelOf = async (task: TaskRecord) => {
    const setup = await host.prepare(task, new AbortController().signal);
    await setup.release?.();
    return setup.modelRef;
  };
  return { service, host, record, modelOf };
}

describe("Core routes", () => {
  it("offers routes by name, runs a task on the route's first model, and moves on from one that failed", async () => {
    const { host, record, modelOf } = await serviceFixture();
    expect(host.modelChoices!({ ...origin, scope })).toEqual(["test:main", "编码"]);
    expect(await modelOf(record)).toBe("test:first");
    // A model the route names that is not there is passed over.
    expect(await host.reroute!(record, "test:first", "rate_limit")).toMatchObject({ modelRef: "test:second" });
    // Resting, it is passed over by new work too.
    expect(await modelOf(record)).toBe("test:second");
    // The trouble of one request is no reason to change models.
    expect(await host.reroute!(record, "test:second", "context_limit")).toBeUndefined();
    // A model of no route goes on as it did.
    expect(await host.reroute!({ ...record, modelRef: "test:main" }, "test:main", "rate_limit")).toBeUndefined();
  });

  it("goes back to the first model once it has rested", async () => {
    const { host, record, modelOf } = await serviceFixture(0);
    expect(await host.reroute!(record, "test:first", "quota")).toMatchObject({ modelRef: "test:second" });
    expect(await modelOf(record)).toBe("test:first");
  });
});

describe("a task on a route", () => {
  it("goes on with the route's next model in the same run when its model fails", async () => {
    const path = await directory();
    const requests: string[] = [];
    const first = failingModel(429, () => requests.push("first"));
    const second = reportingModel(() => requests.push("second"));
    const reroute = vi.fn(async () => ({ modelRef: "p:second", model: second, images: false }));
    const notify = vi.fn(async () => "delivered" as const);
    const manager = new Tasks(path, {
      modelChoices: () => ["p:first", "编码"],
      modelRetries: () => 0,
      prepare: async () => ({ modelRef: "p:first", config: { model: first } }),
      reroute,
      notify,
      diagnostic: vi.fn(),
      changed() {},
    });
    await manager.start();
    try {
      const task = await manager.create(origin, "content", "work", "work", [], { model: "编码" });
      await waitForTask(async () => expect((await manager.store.get(task.id))?.status).toBe("succeeded"));
      expect(requests).toEqual(["first", "second"]);
      expect(reroute).toHaveBeenCalledWith(expect.objectContaining({ id: task.id, modelRef: "编码" }), "p:first", "rate_limit");
      expect((await manager.store.get(task.id))?.result).toBe("做完了");
    } finally {
      await manager.stop();
    }
  });
});
