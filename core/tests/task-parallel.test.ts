import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { convertArrayToReadableStream } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

import { DEFAULT_TASK_LIMITS } from "../src/tasks/limits.js";
import { Tasks } from "../src/tasks/manager.js";
import { MockLanguageModelV3 } from "./helpers/code-mode.js";
import { waitForTask } from "./helpers/wait.js";

const MAX_RUNNING_TASKS = DEFAULT_TASK_LIMITS.maxRunning;

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
const origin = { channel: "channel", session: "session.jsonl" };

/** A worker model whose every request waits until the test lets it report; `prompts` holds what each request saw. */
function gatedModel() {
  const gates: (() => void)[] = [];
  const prompts: string[] = [];
  let active = 0,
    peak = 0;
  const model = new MockLanguageModelV3({
    doStream: async ({ prompt }) => {
      prompts.push(JSON.stringify(prompt));
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => gates.push(resolve));
      active--;
      return {
        stream: convertArrayToReadableStream([
          { type: "stream-start", warnings: [] },
          {
            type: "tool-call",
            toolCallId: "report",
            toolName: "task_report",
            input: JSON.stringify({ status: "succeeded", result: `报告 ${prompts.length}` }),
          },
          {
            type: "finish",
            finishReason: { unified: "tool-calls", raw: "tool-calls" },
            usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
          },
        ]),
      };
    },
  });
  return { model, gates, prompts, peak: () => peak };
}

async function manager(model: MockLanguageModelV3) {
  const directory = await mkdtemp(join(tmpdir(), "yesimbot-task-parallel-"));
  directories.push(directory);
  const tasks = new Tasks(directory, { prepare: async () => ({ config: { model } }), notify: async () => "delivered", diagnostic: vi.fn(), changed() {} });
  await tasks.start();
  return tasks;
}

it("runs up to four tasks at once and starts the next when one ends", async () => {
  const { model, gates, peak } = gatedModel();
  const tasks = await manager(model);
  try {
    const created = [];
    for (let index = 0; index < MAX_RUNNING_TASKS + 1; index++) created.push(await tasks.create(origin, "content", `任务 ${index}`, `key-${index}`));
    await waitForTask(() => expect(gates).toHaveLength(MAX_RUNNING_TASKS));
    expect((await tasks.store.get(created.at(-1)!.id))?.status).toBe("queued");
    gates[0]!();
    await waitForTask(() => expect(gates).toHaveLength(MAX_RUNNING_TASKS + 1));
    for (const open of gates.slice(1)) open();
    await waitForTask(async () => expect((await tasks.store.list()).every((task) => task.status === "succeeded")).toBe(true));
    expect(peak()).toBe(MAX_RUNNING_TASKS);
  } finally {
    await tasks.stop();
  }
});

it("starts a task set to wait for others after they stopped, with their reports", async () => {
  const { model, gates, prompts } = gatedModel();
  const tasks = await manager(model);
  try {
    const first = await tasks.create(origin, "content", "先查资料", "first");
    const second = await tasks.create(origin, "content", "再整理", "second", [], { after: [first.id] });
    await waitForTask(() => expect(gates).toHaveLength(1));
    expect((await tasks.store.get(second.id))?.status).toBe("queued");
    gates[0]!();
    await waitForTask(() => expect(gates).toHaveLength(2));
    expect(prompts[1]).toContain("这项任务排在下面的后台任务之后开始");
    expect(prompts[1]).toContain("报告 1");
    gates[1]!();
    await waitForTask(async () => expect((await tasks.store.get(second.id))?.status).toBe("succeeded"));
  } finally {
    await tasks.stop();
  }
});

it("refuses to wait for a task of another conversation or one that does not exist", async () => {
  const { model, gates } = gatedModel();
  const tasks = await manager(model);
  try {
    const other = await tasks.create({ channel: "other", session: "session.jsonl" }, "content", "别处的任务", "other");
    await expect(tasks.create(origin, "content", "等它", "waits", [], { after: [other.id] })).rejects.toThrow("task_after_invalid");
    await expect(tasks.create(origin, "content", "等它", "waits", [], { after: ["00000000-0000-4000-8000-000000000000"] })).rejects.toThrow(
      "task_after_invalid",
    );
    await waitForTask(() => expect(gates).toHaveLength(1));
    gates[0]!();
  } finally {
    await tasks.stop();
  }
});

it("releases a task waiting for a cancelled one", async () => {
  const { model, gates } = gatedModel();
  const tasks = await manager(model);
  try {
    const blocker = await tasks.create(origin, "content", "占着", "blocker");
    const first = await tasks.create(origin, "content", "先做", "first", [], { after: [blocker.id] });
    const second = await tasks.create(origin, "content", "后做", "second", [], { after: [first.id] });
    await waitForTask(() => expect(gates).toHaveLength(1));
    await tasks.cancel(first.id);
    gates[0]!();
    await waitForTask(() => expect(gates).toHaveLength(2));
    gates[1]!();
    await waitForTask(async () => expect((await tasks.store.get(second.id))?.status).toBe("succeeded"));
  } finally {
    await tasks.stop();
  }
});
