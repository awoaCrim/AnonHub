import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentTool } from "@yesimbot/agent-runtime";
import { convertArrayToReadableStream } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

import { compactionSettings } from "../src/tasks/compaction.js";
import { Tasks } from "../src/tasks/manager.js";
import { MockLanguageModelV3 } from "./helpers/code-mode.js";
import { waitForTask } from "./helpers/wait.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const origin = { channel: "channel", session: "s.jsonl" };

function toolStream(name: string, input: unknown, id: string, inputTokens = 1) {
  return {
    stream: convertArrayToReadableStream([
      { type: "stream-start" as const, warnings: [] },
      { type: "tool-call" as const, toolCallId: id, toolName: name, input: JSON.stringify(input) },
      {
        type: "finish" as const,
        finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
        usage: { inputTokens: { total: inputTokens }, outputTokens: { total: 1 } },
      },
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
      { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } },
    ]),
  };
}

it("keeps a worker's plan with its task, past a compaction, and shows the main conversation how far it is", async () => {
  const requests: string[] = [];
  const plan = [
    { text: "登录后台", status: "done" },
    { text: "核对三处配置", status: "in_progress" },
    { text: "写结论", status: "pending" },
  ];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      requests.push(JSON.stringify(options.prompt));
      if (!options.tools?.length) return textStream("【交接】后台已登录，配置还没核对。\n【经验】无变化");
      // The provider counts the plan's step as all but the reserve of the default 200K window: the next request compacts.
      if (requests.length === 1) return toolStream("task_plan", { items: plan }, "plan-1", 170000);
      return toolStream("task_report", { status: "succeeded", result: "核对完了。" }, "report-1");
    },
  });
  const root = await mkdtemp(join(tmpdir(), "yib-task-plan-"));
  directories.push(root);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const manager = new Tasks(root, {
    // The history is tiny beside the usage the provider reports: with no share of the window kept, only the last whole step stays.
    prepare: async () => ({ compaction: compactionSettings({ recentPercent: 0 }), config: { model } }),
    // The result waits, so the task is seen with its plan before it is delivered.
    notify: async () => {
      await held;
      return "delivered";
    },
    diagnostic: vi.fn(),
    changed() {},
  });
  await manager.start();
  try {
    const task = await manager.create(origin, "content", "核对后台配置", "plan");
    await waitForTask(async () => expect((await manager.store.get(task.id))?.status).toBe("succeeded"));
    // After the compaction the worker reads its plan back with the handoff.
    expect(requests).toHaveLength(3);
    expect(requests[2]).toContain("后台已登录，配置还没核对。");
    expect(requests[2]).toContain("当前计划");
    expect(requests[2]).toContain("[进行中] 核对三处配置");
    expect((await manager.store.get(task.id))?.plan).toEqual(plan);
    const status = (manager.plugin(origin).tools as AgentTool[]).find((tool) => tool.name === "task_status")!;
    expect(await status.execute({}, {} as never)).toMatchObject({ tasks: [{ id: task.id, plan: "1/3 步完成，正在：核对三处配置" }] });
    expect(await status.execute({ id: task.id }, {} as never)).toMatchObject({ plan });
  } finally {
    release();
    await manager.stop();
  }
});
