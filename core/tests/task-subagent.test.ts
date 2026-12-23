import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import type { AgentTool } from "@yesimbot/agent-runtime";
import { convertArrayToReadableStream } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod/v4";

import { DEFAULT_TASK_LIMITS, type TaskLimits } from "../src/tasks/limits.js";
import { Tasks, WORKER_TOOLS } from "../src/tasks/manager.js";
import { SubagentSlots } from "../src/tasks/subagent.js";
import { runtimeToolBoundary } from "../src/tasks/tool-execution.js";
import { callableTools, MockLanguageModelV3 } from "./helpers/code-mode.js";
import { waitForTask } from "./helpers/wait.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const origin = { channel: "channel", session: "s.jsonl" };
const usage = { inputTokens: { total: 1 }, outputTokens: { total: 1 } };

function toolStream(name: string, input: unknown, id: string) {
  return {
    stream: convertArrayToReadableStream([
      { type: "stream-start" as const, warnings: [] },
      { type: "tool-call" as const, toolCallId: id, toolName: name, input: JSON.stringify(input) },
      { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: "tool-calls" }, usage },
    ]),
  };
}

function textStream(text: string) {
  return {
    stream: convertArrayToReadableStream([
      { type: "stream-start" as const, warnings: [] },
      { type: "text-start" as const, id: "t" },
      { type: "text-delta" as const, id: "t", delta: text },
      { type: "text-end" as const, id: "t" },
      { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage },
    ]),
  };
}

const system = (options: LanguageModelV3CallOptions) => JSON.stringify(options.prompt.filter((message) => message.role === "system"));

// User, 2026-12-18: a 子 bot may send out one-off subagents on its own model and thinking level.
it("lets a worker send out a one-off subagent on its own model and tools, and use its answer", async () => {
  const worker: LanguageModelV3CallOptions[] = [];
  const subagent: LanguageModelV3CallOptions[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      if (!callableTools(options).includes("task_report")) {
        subagent.push(options);
        return textStream("子代理查到：磁盘还剩 42%。");
      }
      worker.push(options);
      if (worker.length === 1) return toolStream("subagent", { instruction: "查一下磁盘还剩多少" }, "sub-1");
      return toolStream("task_report", { status: "succeeded", result: "磁盘还剩 42%。" }, "report-1");
    },
  });
  const root = await mkdtemp(join(tmpdir(), "yib-task-subagent-"));
  directories.push(root);
  // The host's own boundary, which keeps out every tool without a declaration.
  const toolBoundary = runtimeToolBoundary({ platform: "web", kind: "direct" }, "task", WORKER_TOOLS);
  const manager = new Tasks(root, {
    prepare: async () => ({ config: { model, toolBoundary } }),
    notify: async () => "delivered",
    diagnostic: vi.fn(),
    changed() {},
  });
  await manager.start();
  try {
    const task = await manager.create(origin, "content", "看看磁盘", "subagent");
    await waitForTask(async () => expect((await manager.store.get(task.id))?.status).toBe("succeeded"));
    expect(callableTools(worker[0]!)).toContain("subagent");
    // Scripts are told how to call their tools instead of guessing or asking first.
    expect(system(worker[0]!)).toMatch(/### `subagent`.*instruction: string/);
    // From a blank context, given only its instruction, without the worker's own tools.
    expect(subagent).toHaveLength(1);
    expect(JSON.stringify(subagent[0]!.prompt)).toContain("查一下磁盘还剩多少");
    expect(JSON.stringify(subagent[0]!.prompt)).not.toContain("看看磁盘");
    const offered = callableTools(subagent[0]!);
    for (const name of ["subagent", "task_report", "task_plan", "task_lessons"]) expect(offered).not.toContain(name);
    expect(JSON.stringify(worker[1]!.prompt)).toContain("子代理查到：磁盘还剩 42%。");
  } finally {
    await manager.stop();
  }
});

it("runs at most the configured number of one task's subagents at once, and the rest in turn", async () => {
  let limit = 2;
  const slots = new SubagentSlots(() => limit);
  let running = 0;
  let most = 0;
  const releases: (() => void)[] = [];
  const job = (index: number) =>
    slots.run(new AbortController().signal, async () => {
      running++;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => releases.push(resolve));
      running--;
      return index;
    });
  const all = Promise.all([1, 2, 3, 4].map(job));
  await vi.waitFor(() => expect(releases).toHaveLength(2));
  releases.shift()!();
  await vi.waitFor(() => expect(releases).toHaveLength(2));
  limit = 3;
  releases.shift()!();
  await vi.waitFor(() => expect(releases).toHaveLength(2));
  while (releases.length) releases.shift()!();
  expect(await all).toEqual([1, 2, 3, 4]);
  expect(most).toBe(2);
});

it("stops waiting for a slot once the task is cancelled", async () => {
  const slots = new SubagentSlots(() => 1);
  let release!: () => void;
  const first = slots.run(new AbortController().signal, () => new Promise<void>((resolve) => (release = resolve)));
  const controller = new AbortController();
  const second = slots.run(controller.signal, async () => "ran");
  controller.abort(new Error("cancelled"));
  await expect(second).rejects.toThrow("cancelled");
  release();
  await first;
});

describe("the main bot's subagent, within its turn", () => {
  const read = vi.fn(async () => "价格 42 元");
  const write = vi.fn(async () => "ok");
  const tool = (name: string, executionKind: "read" | "service" | "content", execute: () => Promise<unknown>) => ({
    name,
    description: name,
    inputSchema: z.strictObject({}),
    capability: { platforms: ["web"], executionKind },
    execute,
  });

  async function lookup(model: MockLanguageModelV3, limits: Partial<TaskLimits> = {}, signal = new AbortController().signal) {
    const root = await mkdtemp(join(tmpdir(), "yib-task-lookup-"));
    directories.push(root);
    const release = vi.fn(async () => {});
    const toolBoundary = runtimeToolBoundary({ platform: "web", kind: "direct" }, "task", WORKER_TOOLS);
    const tools = [tool("look", "read", read), tool("publish", "service", write), tool("save", "content", write)];
    const manager = new Tasks(root, {
      limits: { ...DEFAULT_TASK_LIMITS, ...limits },
      prepare: async () => ({ config: { model, toolBoundary, tools }, release }),
      notify: async () => "delivered",
      diagnostic: vi.fn(),
      changed() {},
    });
    await manager.start();
    try {
      const subagent = (manager.plugin(origin).tools as AgentTool<never>[]).find((item) => item.name === "subagent")!;
      return await subagent.execute({ instruction: "查一下现在的价格" } as never, { messages: [], abortSignal: signal } as never);
    } finally {
      expect(release).toHaveBeenCalledOnce();
      expect(await manager.store.list()).toEqual([]);
      await manager.stop();
    }
  }

  it("is offered only what reads, and hands back its answer", async () => {
    const requests: LanguageModelV3CallOptions[] = [];
    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        requests.push(options);
        return requests.length === 1 ? toolStream("look", {}, "look-1") : textStream("现在是 42 元。");
      },
    });
    expect(await lookup(model)).toEqual({ result: "现在是 42 元。" });
    expect(callableTools(requests[0]!)).toContain("look");
    for (const name of ["publish", "save", "subagent", "task_report"]) expect(callableTools(requests[0]!)).not.toContain(name);
    expect(system(requests[0]!)).toContain("最多 15 步、120 秒");
    expect(JSON.stringify(requests[1]!.prompt)).toContain("价格 42 元");
    expect(JSON.stringify(requests)).not.toContain("现在直接写出回答");
    expect(write).not.toHaveBeenCalled();
  });

  it("is told to answer at its last step, and cut off if it goes on instead", async () => {
    const requests: LanguageModelV3CallOptions[] = [];
    const answering = new MockLanguageModelV3({
      doStream: async (options) => {
        requests.push(options);
        return JSON.stringify(options.prompt.at(-1)).includes("现在直接写出回答")
          ? textStream("只查到一半。")
          : toolStream("look", {}, `look-${requests.length}`);
      },
    });
    expect(await lookup(answering, { lookupSteps: 3 })).toEqual({ result: "只查到一半。" });
    expect(requests).toHaveLength(3);
    let calls = 0;
    const stubborn = new MockLanguageModelV3({ doStream: async () => toolStream("look", {}, `look-${++calls}`) });
    expect(await lookup(stubborn, { lookupSteps: 2 })).toEqual({ result: expect.any(String), unfinished: expect.stringContaining("2 步") });
    expect(calls).toBe(2);
  });

  it("stops a tool that takes too long, in time to write its answer", async () => {
    read.mockImplementationOnce(() => new Promise(() => {}));
    let calls = 0;
    const model = new MockLanguageModelV3({ doStream: async () => (++calls === 1 ? toolStream("look", {}, "look-1") : textStream("没有等到结果。")) });
    expect(await lookup(model, { lookupSeconds: 1 })).toEqual({ result: "没有等到结果。" });
  });

  it("does not hold the turn past its time when the model itself hangs, and ends with the turn", async () => {
    const hanging = () =>
      new MockLanguageModelV3({
        doStream: ({ abortSignal }) => new Promise((_, reject) => abortSignal?.addEventListener("abort", () => reject(new Error("aborted")))),
      });
    expect(await lookup(hanging(), { lookupSeconds: 1 })).toMatchObject({ unfinished: expect.stringContaining("1 秒") });
    const turn = new AbortController();
    setTimeout(() => turn.abort(new Error("stopped")), 100);
    await expect(lookup(hanging(), {}, turn.signal)).rejects.toThrow("stopped");
  });
});
