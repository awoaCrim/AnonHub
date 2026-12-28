import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentTool } from "@yesimbot/agent-runtime";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod/v4";

import { Tasks } from "../src/tasks/manager.js";
import type { TaskRecord } from "../src/tasks/store.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function manager(host: Partial<ConstructorParameters<typeof Tasks>[1]> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "yib-task-failures-"));
  dirs.push(dir);
  const tasks = new Tasks(dir, { prepare: vi.fn(), notify: async () => "delivered", diagnostic: vi.fn(), changed() {}, ...host });
  return tasks;
}

const origin = { channel: "channel", session: "s.jsonl" };

// User, 2026-12-20: a daily job was handed over again eleven times as it failed the same way each time.
it("counts how many times in a row the same work failed, with the reasons of the earlier ones", async () => {
  const tasks = await manager();
  let n = 0;
  const run = async (fields: Partial<TaskRecord>, status: TaskRecord["status"], result: string) => {
    const { record } = await tasks.store.create({
      key: `k${n++}`,
      channel: "channel",
      session: "s.jsonl",
      kind: fields.kind ?? "task",
      instruction: fields.instruction ?? "做事",
      ...(fields.agent ? { agent: fields.agent } : {}),
    });
    return tasks.store.update(record.id, (row) => {
      Object.assign(row, fields, { status, result, updatedAt: row.updatedAt + n });
    });
  };
  await run({ agent: "ops" }, "failed", "第零次");
  await run({ agent: "ops" }, "succeeded", "好了");
  await run({ agent: "ops" }, "failed", "第一次\n细节");
  await run({ agent: "other" }, "failed", "别的 bot");
  await run({ agent: "ops" }, "cancelled", "取消的不算");
  await run({ agent: "ops", modelFailure: { kind: "quota", status: 403, said: "全站额度已用完" } }, "failed", "第二次");
  const latest = await run({ agent: "ops" }, "unknown", "第三次");
  const streak = await tasks.failureStreak(latest);
  expect(streak).toMatchObject({ count: 3, of: "bot「ops」" });
  expect(streak!.earlier[0]).toContain("额度不足");
  expect(streak!.earlier[1]).toBe("第一次");
  // Once is no streak, and a schedule is the same work only with the same instruction.
  const once = await run({ kind: "schedule", instruction: "日常" }, "failed", "x");
  expect(await tasks.failureStreak(once)).toBeUndefined();
  await run({ kind: "schedule", instruction: "别的计划" }, "failed", "y");
  expect(await tasks.failureStreak(await run({ kind: "schedule", instruction: "日常" }, "failed", "z"))).toMatchObject({
    count: 2,
    of: "这个定时任务",
    earlier: ["x"],
  });
});

it("tells when a report's run began and what else of its conversation is under way", async () => {
  const tasks = await manager();
  const add = async (key: string, fields: Partial<TaskRecord>) => {
    const { record } = await tasks.store.create({ key, channel: "channel", session: "s.jsonl", kind: "task", instruction: "加上订阅\n细节" });
    return tasks.store.update(record.id, (row) => void Object.assign(row, fields));
  };
  const reported = await add("a", { status: "failed", startedAt: 5000 });
  const running = await add("b", { status: "running", agent: "ops" });
  const queued = await add("c", { status: "queued", title: "补签" });
  await add("d", { status: "succeeded" });
  await add("e", { status: "running", kind: "schedule" });
  await add("f", { status: "running", group: "g" });
  await add("g", { status: "running", channel: "elsewhere" });
  const { since, ongoing } = await tasks.surroundings(reported);
  expect(since).toBe(5000);
  expect(ongoing).toHaveLength(2);
  expect(ongoing).toEqual(
    expect.arrayContaining([
      { id: running.id, agent: "ops", title: "加上订阅", status: "running" },
      { id: queued.id, title: "补签", status: "queued" },
    ]),
  );
});

// User, 2026-12-20: the main bot could not tell a stuck run from a slow one.
it("shows when a running task's model last answered and the step it is on", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let calls = 0;
  const finish = (toolName: string, input: unknown) => ({
    stream: convertArrayToReadableStream([
      { type: "stream-start" as const, warnings: [] },
      { type: "tool-call" as const, toolCallId: `call-${calls}`, toolName, input: JSON.stringify(input) },
      {
        type: "finish" as const,
        finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
      },
    ]),
  });
  const model = new MockLanguageModelV3({
    doStream: async () =>
      ++calls === 1 ? finish("codemode", { code: "await tools.slow_lookup({});" }) : finish("task_report", { status: "succeeded", result: "查完了。" }),
  });
  const slow = {
    name: "slow_lookup",
    description: "slow",
    executionKind: "content",
    inputSchema: z.object({}),
    execute: async () => (await held, "ok"),
  } as never as AgentTool;
  const tasks = await manager({ prepare: async () => ({ config: { model, tools: [slow] } }) });
  await tasks.start();
  try {
    const task = await tasks.create(origin, "content", "查一下", "live", []);
    const status = (tasks.plugin(origin).tools as AgentTool[]).find((tool) => tool.name === "task_status")!;
    const shown = async () => ((await status.execute({}, {} as never)) as { tasks: Record<string, unknown>[] }).tasks.find((row) => row.id === task.id)!;
    await vi.waitFor(
      async () => expect(await shown()).toMatchObject({ status: "running", steps: 1, lastStep: expect.stringMatching(/^slow_lookup：进行中，已 /) }),
      {
        timeout: 5000,
      },
    );
    expect(await shown()).toHaveProperty("lastAnswerAt");
    const detail = (await status.execute({ id: task.id }, {} as never)) as { progress: Record<string, unknown> };
    expect(detail.progress).toMatchObject({ steps: 1, recentSteps: [expect.stringMatching(/^slow_lookup：进行中，已 /)], runningFor: expect.any(String) });
    release();
    await vi.waitFor(async () => expect((await tasks.store.get(task.id))?.result).toBe("查完了。"), { timeout: 5000 });
    expect(await shown()).not.toHaveProperty("lastStep");
  } finally {
    release();
    await tasks.stop();
  }
});
