import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AgentTool } from "@yesimbot/agent-runtime";
import { MockLanguageModelV3, convertArrayToReadableStream } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

import { AgentMemory, MAX_AGENTS_PER_CONVERSATION } from "../src/tasks/agents.js";
import { Tasks } from "../src/tasks/manager.js";

// User, 2026-12-01: the bot sets up its own 职能, lessons are kept per 职能, and work resumes on a 职能's session.
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const origin = { channel: "channel-a", session: "first.jsonl" };
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const execution = (toolCallId: string) => ({ turnId: `turn-${toolCallId}`, toolCallId, messages: [] }) as never;
const report = (input: Record<string, unknown>, id: string) => ({
  stream: convertArrayToReadableStream([
    { type: "stream-start", warnings: [] },
    { type: "tool-call", toolCallId: id, toolName: "task_report", input: JSON.stringify(input) },
    { type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage },
  ] as never),
});

async function harness(reports: Record<string, unknown>[]) {
  const path = await mkdtemp(join(tmpdir(), "yib-task-agents-"));
  dirs.push(path);
  const requests: { system: string; messages: string }[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      const system = options.prompt.filter((message) => message.role === "system").map((message) => String(message.content));
      requests.push({ system: system.join("\n"), messages: JSON.stringify(options.prompt.filter((message) => message.role !== "system")) });
      return report(reports[requests.length - 1]!, `call-${requests.length}`) as never;
    },
  });
  const notify = vi.fn(async () => "delivered" as const);
  const manager = new Tasks(path, { prepare: async () => ({ config: { model, tools: [] as AgentTool[] } }), notify, diagnostic: vi.fn(), changed: vi.fn() });
  await manager.start();
  const tools = manager.plugin(origin).tools as AgentTool[];
  const create = tools.find((tool) => tool.name === "task_create")!;
  const status = tools.find((tool) => tool.name === "task_status")!;
  const settled = async (id: string) => vi.waitFor(async () => expect((await manager.store.get(id))?.status).toBe("succeeded"));
  return { path, manager, requests, notify, create, status, settled };
}

it("lets the bot set up a 职能 with a duty, and refuses a new one without", async () => {
  const { manager, create, status, settled } = await harness([{ status: "succeeded", result: "额度正常" }]);
  try {
    expect(await create.execute({ agent: "agy 管家", kind: "computer", instruction: "看额度", timeLimitMinutes: 10 }, execution("a"))).toMatchObject({
      ok: false,
      error: { code: "task_agent_duty_required" },
    });
    const task = (await create.execute(
      { agent: "agy 管家", duty: "照看 agy 账号的激活和额度", kind: "computer", instruction: "看额度", timeLimitMinutes: 10 },
      execution("b"),
    )) as { id: string };
    expect(await manager.store.get(task.id)).toMatchObject({ agent: "agy 管家", kind: "computer" });
    expect(await manager.agents.get(origin.channel, "agy 管家")).toMatchObject({ duty: "照看 agy 账号的激活和额度", taskId: task.id });
    expect(await status.execute({}, execution("s"))).toMatchObject({ agents: [{ name: "agy 管家", duty: "照看 agy 账号的激活和额度", taskId: task.id }] });
    await settled(task.id);
    // Other conversations have their own 职能.
    expect(await manager.agents.list("channel-b")).toEqual([]);
  } finally {
    await manager.stop();
  }
});

it("resumes an idle 职能's session with only the new work, and keeps its lessons", async () => {
  const { path, manager, requests, create, settled } = await harness([
    { status: "succeeded", result: "已激活", artifacts: ["workspace:///before.png"], memory: "激活入口在设置页；重置后额度栏显示 0。" },
    { status: "succeeded", result: "重置后又激活了", artifacts: ["workspace:///after.png"] },
  ]);
  try {
    const first = (await create.execute(
      { agent: "agy 管家", duty: "照看 agy 账号的激活和额度", kind: "computer", instruction: "激活 agy", timeLimitMinutes: 10 },
      execution("a"),
    )) as { id: string };
    await settled(first.id);
    expect(requests[0]!.system).toContain("你负责「agy 管家」这个职能：照看 agy 账号的激活和额度");
    expect(requests[0]!.system).not.toContain("之前的任务记下的经验");
    expect(await readFile(join(path, "agents", "channel-a", `${encodeURIComponent("agy 管家")}.md`), "utf8")).toBe("激活入口在设置页；重置后额度栏显示 0。\n");

    const second = (await create.execute(
      { agent: "agy 管家", kind: "computer", instruction: "它被重置了，再激活一次", timeLimitMinutes: 15 },
      execution("b"),
    )) as {
      id: string;
    };
    expect(second.id).toBe(first.id);
    await settled(first.id);
    expect(requests[1]!.system).toContain("这个职能之前的任务记下的经验（照着用，和实际不符时以实际为准）：\n激活入口在设置页；重置后额度栏显示 0。");
    // The earlier run is in the transcript; the resumed run adds the new work, not the first delegation again.
    expect(requests[1]!.messages).toContain("已激活");
    expect(requests[1]!.messages.match(/激活 agy/g)).toHaveLength(1);
    expect(requests[1]!.messages).toContain("主对话的新要求：它被重置了，再激活一次");
    const record = (await manager.store.get(first.id))!;
    expect(record).toMatchObject({ result: "重置后又激活了", timeLimitMinutes: 15, artifacts: ["workspace:///before.png", "workspace:///after.png"] });
    expect(record.followUp).toBeUndefined();
    expect(await manager.memory.read(origin.channel, "agy 管家")).toBe("激活入口在设置页；重置后额度栏显示 0。");
  } finally {
    await manager.stop();
  }
});

it("opens another session for a 职能 that is busy or needs other tools now", async () => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  const { manager, create } = await harness([]);
  // The first session never finishes while the second delegation comes in.
  await manager.store.create({ ...origin, key: "busy", kind: "computer", agent: "运维", instruction: "装 komari" });
  try {
    const busy = (await manager.store.list(origin.channel))[0]!;
    await manager.store.update(busy.id, (row) => {
      row.status = "running";
    });
    await manager.agents.save(origin.channel, "运维", { duty: "服务器上的运维", taskId: busy.id });
    const other = (await create.execute({ agent: "运维", kind: "computer", instruction: "看磁盘", timeLimitMinutes: 10 }, execution("a"))) as { id: string };
    expect(other.id).not.toBe(busy.id);
    expect((await manager.agents.get(origin.channel, "运维"))?.taskId).toBe(other.id);
    await manager.store.update(other.id, (row) => {
      row.status = "succeeded";
    });
    const content = (await create.execute({ agent: "运维", kind: "content", instruction: "写周报", timeLimitMinutes: 10 }, execution("b"))) as { id: string };
    expect(content.id).not.toBe(other.id);
  } finally {
    release();
    void hold;
    await manager.stop();
  }
});

it("keeps a conversation's 职能 within the limit", async () => {
  const { manager, create } = await harness([]);
  try {
    for (let index = 0; index < MAX_AGENTS_PER_CONVERSATION; index++) await manager.agents.save(origin.channel, `职能${index}`, { duty: "x" });
    expect(await create.execute({ agent: "再一个", duty: "y", kind: "content", instruction: "z", timeLimitMinutes: 10 }, execution("a"))).toMatchObject({
      ok: false,
      error: { code: "task_agent_limit" },
    });
  } finally {
    await manager.stop();
  }
});

it("keeps both rewrites when two tasks of one 职能 change the lessons at once", async () => {
  const path = await mkdtemp(join(tmpdir(), "yib-agent-memory-"));
  dirs.push(path);
  const memory = new AgentMemory(path);
  await memory.write("c", "资料", "旧经验", "");
  await memory.write("c", "资料", "任务一的经验", "旧经验");
  await memory.write("c", "资料", "任务二的经验", "旧经验");
  expect(await memory.read("c", "资料")).toBe("任务一的经验\n\n任务二的经验");
});

it("does not resume a schedule's run or a paused task another task took over", async () => {
  const { manager } = await harness([]);
  try {
    const { record: run } = await manager.store.create({ ...origin, key: "s", kind: "schedule", instruction: "心跳检查「x」" });
    await manager.store.update(run.id, (row) => {
      row.status = "succeeded";
    });
    await expect(manager.update(run.id, "再查一次", origin.channel)).rejects.toMatchObject({ code: "task_already_finished" });
    const { record: paused } = await manager.store.create({ ...origin, key: "p", kind: "content", instruction: "整理" });
    await manager.store.update(paused.id, (row) => {
      row.status = "waiting";
      row.pauseReason = "context_budget";
      row.continuedBy = run.id;
    });
    await expect(manager.update(paused.id, "接着整理", origin.channel)).rejects.toMatchObject({ code: "task_already_finished" });
  } finally {
    await manager.stop();
  }
});
