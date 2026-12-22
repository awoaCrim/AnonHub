import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { convertArrayToReadableStream } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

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
      if (system(options).includes("一次性子代理")) {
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
