import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AgentTool } from "@yesimbot/agent-runtime";
import { convertArrayToReadableStream } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

import { Instructions } from "../src/agents/instructions.js";
import { AgentMemory, MAX_AGENTS, type CharacterBot, type CharacterBots } from "../src/tasks/agents.js";
import { askedLine, historyPage, mentioned, type GroupWord } from "../src/tasks/groups.js";
import { agentHasTool, Tasks, WORKER_TOOLS } from "../src/tasks/manager.js";
import { runtimeToolBoundary } from "../src/tasks/tool-execution.js";
import { callableTools, MockLanguageModelV3 } from "./helpers/code-mode.js";
import { waitForTask } from "./helpers/wait.js";

// User, 2026-12-01: work resumes on the session of who did it before, with the lessons kept. User, 2026-12-02: these are
// 子 bot of the whole instance, configured by the main bot (duty, persona, tools, computer); they never speak to the user.
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const origin = { channel: "channel-a", session: "first.jsonl" };
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const execution = (toolCallId: string) => ({ turnId: `turn-${toolCallId}`, toolCallId, messages: [] }) as never;
// A step that calls `call` instead of reporting, when the scripted entry names one.
const report = ({ call, ...input }: Record<string, unknown>, id: string) => ({
  stream: convertArrayToReadableStream([
    { type: "stream-start", warnings: [] },
    call
      ? { type: "tool-call", toolCallId: id, toolName: (call as { name: string }).name, input: JSON.stringify((call as { input: unknown }).input) }
      : { type: "tool-call", toolCallId: id, toolName: "task_report", input: JSON.stringify(input) },
    { type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage },
  ] as never),
});

const COMPUTER = "0b0d6c4e-6a53-4d6e-9f3b-2f3a8f0f8a11";
const workerTools = ["computer_exec", "bash", "gmail_send", "read_file", "edit_file"].map(
  (name) =>
    ({
      name,
      description: name,
      executionKind: name === "gmail_send" ? "service" : name === "computer_exec" ? "computer" : "content",
      inputSchema: z.object({}),
      execute: async () => ({}),
    }) as never as AgentTool,
);

/** The pictures of the conversation a call comes from, by address. */
const PICTURES: Record<string, { bytes: Uint8Array; mediaType: string }> = {
  "asset://png": { bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), mediaType: "image/png" },
  "asset://text": { bytes: new TextEncoder().encode("不是图"), mediaType: "text/plain" },
};

async function harness(reports: Record<string, unknown>[]) {
  const path = await mkdtemp(join(tmpdir(), "yib-task-agents-"));
  dirs.push(path);
  const requests: { system: string; messages: string; tools: string[] }[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      const system = options.prompt.filter((message) => message.role === "system").map((message) => String(message.content));
      requests.push({
        system: system.join("\n"),
        messages: JSON.stringify(options.prompt.filter((message) => message.role !== "system")),
        tools: callableTools(options),
      });
      return report(reports[requests.length - 1]!, `call-${requests.length}`) as never;
    },
  });
  const notify = vi.fn(async () => "delivered" as const);
  // A 普通 bot's AGENTS.md in its character's folder, as `characters` below has it.
  const instructions = new Instructions({ path: (character = "rin") => join(path, "characters", character, "AGENTS.md") }, () => () => {});
  const manager = new Tasks(path, {
    prepare: async () => ({ config: { model, tools: workerTools } }),
    computers: async () => [{ id: COMPUTER, name: "办公室的电脑" }],
    open: async (_origin, uri) => {
      if (!PICTURES[uri]) throw new Error("resource_not_found");
      return PICTURES[uri];
    },
    notify,
    diagnostic: vi.fn(),
    changed: vi.fn(),
    instructions,
  });
  await manager.start();
  const tools = manager.plugin(origin).tools as AgentTool[];
  const create = tools.find((tool) => tool.name === "task_create")!;
  const status = tools.find((tool) => tool.name === "task_status")!;
  const configure = tools.find((tool) => tool.name === "task_agent")!;
  const settled = async (id: string) => waitForTask(async () => expect((await manager.store.get(id))?.status).toBe("succeeded"));
  return { path, manager, requests, instructions, notify, create, status, configure, settled };
}

it("lets the main bot configure a 子 bot, and delegates only to one that exists", async () => {
  const { manager, create, status, configure, settled, requests } = await harness([{ status: "succeeded", result: "额度正常" }]);
  try {
    expect(await create.execute({ sessionTitle: "工作", agent: "agy 管家", instruction: "看额度", timeLimitMinutes: 10 }, execution("a"))).toMatchObject({
      ok: false,
      error: { code: "task_agent_unknown" },
    });
    // A new one needs the work it is responsible for.
    expect(await configure.execute({ name: "agy 管家", persona: "话少" }, execution("b"))).toMatchObject({
      ok: false,
      error: { code: "task_agent_config_required" },
    });
    expect(
      await configure.execute({ name: "agy 管家", duty: "照看 agy 账号的激活和额度", tools: ["computer_exec"], computer: "nope" }, execution("c")),
    ).toMatchObject({ ok: false, error: { code: "task_agent_computer_unknown" }, computers: [{ id: COMPUTER, name: "办公室的电脑" }] });
    expect(
      await configure.execute(
        { name: "agy 管家", duty: "照看 agy 账号的激活和额度", persona: "话少，只报结论。", tools: ["computer_exec"], computer: COMPUTER },
        execution("d"),
      ),
    ).toMatchObject({ name: "agy 管家", persona: "话少，只报结论。", tools: ["computer_exec"], computer: COMPUTER });
    const task = (await create.execute({ sessionTitle: "工作", agent: "agy 管家", instruction: "看额度", timeLimitMinutes: 10 }, execution("e"))) as {
      id: string;
    };
    expect(await manager.store.get(task.id)).toMatchObject({ agent: "agy 管家", kind: "task" });
    const { thread } = (await manager.store.get(task.id))!;
    expect(await status.execute({}, execution("s"))).toMatchObject({
      agents: [
        {
          name: "agy 管家",
          duty: "照看 agy 账号的激活和额度",
          tools: ["computer_exec"],
          computer: COMPUTER,
          sessions: [{ id: thread, title: "工作", state: expect.stringMatching(/正在做|排队中/), rounds: 1 }],
        },
      ],
      tasks: [{ id: task.id, session: thread }],
    });
    await settled(task.id);
    expect(requests[0]!.system).toContain(
      "你是子 bot「agy 管家」，负责：照看 agy 账号的激活和额度\n你的人设（只影响做事的方式和报告的语气，不改变任务范围）：\n话少，只报结论。",
    );
    // Of what a computer task offers it gets the tools it was given, its report, its subagents, and the readers of its own long outputs and earlier tasks.
    expect(requests[0]!.tools.sort()).toEqual(["computer_exec", "read_tool_output", "subagent", "task_history", "task_lessons", "task_plan", "task_report"]);
    // The same 子 bot and its sessions serve every conversation.
    const elsewhere = manager.plugin({ channel: "channel-b", session: "first.jsonl" }).tools as AgentTool[];
    expect(await elsewhere.find((tool) => tool.name === "task_status")!.execute({}, execution("t"))).toMatchObject({
      agents: [{ name: "agy 管家", sessions: [{ id: thread, title: "工作", state: "空闲" }] }],
    });
  } finally {
    await manager.stop();
  }
});

// User, 2026-12-08: a bot searches its earlier work instead of a list in its prompt, and sees it by conversation.
// User, 2026-12-20: and the work of other bots and schedules there too (a failed morning report was task_not_found).
it("lets a bot search and read the earlier work of this conversation, and none of another's", async () => {
  const script: Record<string, unknown>[] = [
    { status: "succeeded", result: "面板改好了，到期时间要用 RFC3339。", artifacts: ["workspace:///panel.png"] },
    { call: { name: "task_history", input: { limit: 2 } } },
    // Filled in once the first task has its id.
    {},
    { status: "succeeded", result: "照上次的做法改完了" },
    {},
    { status: "succeeded", result: "看不到" },
  ];
  const { manager, requests, create, configure, settled } = await harness(script);
  try {
    await configure.execute({ name: "运维", duty: "照看服务器", tools: ["computer_exec"], computer: COMPUTER }, execution("0"));
    const first = (await create.execute(
      { sessionTitle: "工作", agent: "运维", instruction: "改 Komari 面板的到期时间", timeLimitMinutes: 10 },
      execution("a"),
    )) as { id: string };
    await settled(first.id);
    // Finished one after another, the newest first in a search: the schedule's report, this bot's work, an older task.
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    const { record: older } = await manager.store.create({
      key: "older",
      channel: origin.channel,
      session: origin.session,
      kind: "content",
      instruction: "更早的事",
    });
    await manager.store.update(older.id, (row) => void (row.status = "succeeded"));
    await tick();
    await manager.store.update(first.id, () => undefined);
    await tick();
    const { record: report } = await manager.store.create({
      key: "schedule:x",
      channel: origin.channel,
      session: origin.session,
      kind: "schedule",
      instruction: "每日早报",
    });
    await manager.store.update(report.id, (row) => Object.assign(row, { status: "failed", result: "模型服务额度不足。" }));
    script[2] = { call: { name: "task_history", input: { id: report.id } } };
    script[4] = { call: { name: "task_history", input: { id: first.id } } };
    expect(requests[0]!.system).toContain("之前在后台做过的工作（你的、别的 bot 的、定时任务的）用 task_history 查。");
    // A fresh session of this conversation finds it by keywords and reads it in full.
    const second = (await create.execute({ sessionTitle: "工作", agent: "运维", instruction: "再改一台", timeLimitMinutes: 10 }, execution("b"))) as {
      id: string;
    };
    expect(second.id).not.toBe(first.id);
    await settled(second.id);
    expect(requests[1]!.system).not.toContain("改 Komari 面板");
    expect(requests[2]!.messages).toContain(`运维 succeeded：改 Komari 面板的到期时间 → 面板改好了，到期时间要用 RFC3339。（id ${first.id}）`);
    expect(requests[2]!.messages).toContain(`定时任务 failed：每日早报 → 模型服务额度不足。（id ${report.id}）`);
    // `limit` pages: the oldest is left for the next page.
    expect(requests[2]!.messages).toContain("共 3 件，最近的在前，这是第 1–2 件");
    expect(requests[2]!.messages).not.toContain("更早的事");
    expect(requests[3]!.messages).toContain("每日早报");
    // Another conversation does not see this one's work.
    const tools = manager.plugin({ channel: "channel-b", session: "b.jsonl" }).tools as AgentTool[];
    const third = (await tools
      .find((tool) => tool.name === "task_create")!
      .execute({ sessionTitle: "工作", agent: "运维", instruction: "看看", timeLimitMinutes: 10 }, execution("c"))) as { id: string };
    await settled(third.id);
    expect(requests[5]!.messages).toContain("task_not_found");
  } finally {
    await manager.stop();
  }
});

it("gives a 子 bot that edits or writes files readFile too, which a computer's edit needs first", async () => {
  const { manager, requests, create, configure, settled } = await harness([{ status: "succeeded", result: "改好了" }]);
  try {
    await configure.execute({ name: "改配置", duty: "改服务器配置", tools: ["edit_file"] }, execution("a"));
    const task = (await create.execute({ sessionTitle: "工作", agent: "改配置", instruction: "改 nginx 配置", timeLimitMinutes: 10 }, execution("b"))) as {
      id: string;
    };
    await settled(task.id);
    expect(requests[0]!.tools).toEqual(expect.arrayContaining(["edit_file", "read_file"]));
    expect(requests[0]!.tools).not.toContain("bash");
  } finally {
    await manager.stop();
  }
});

it("carries on the session the main bot names, opens another for other work, and refuses a session it cannot find", async () => {
  const { manager, create, configure, settled } = await harness([
    { status: "succeeded", result: "一" },
    { status: "succeeded", result: "二" },
    { status: "succeeded", result: "三" },
    { status: "succeeded", result: "四" },
  ]);
  try {
    await configure.execute({ name: "资料", duty: "查资料", tools: ["bash"] }, execution("a"));
    const work = async (instruction: string, key: string, pick: { session?: string; sessionTitle?: string }) => {
      const task = (await create.execute({ agent: "资料", instruction, timeLimitMinutes: 10, ...pick }, execution(key))) as { id: string };
      await settled(task.id);
      return (await manager.store.get(task.id))!;
    };
    const first = await work("查 A", "b", { sessionTitle: "查资料" });
    await waitForTask(async () =>
      expect(await manager.threads.get(first.thread!)).toMatchObject({ agent: "资料", title: "查资料", conversation: first.conversation }),
    );
    // Each round is a task of its own, in the session's conversation.
    const second = await work("接着查 B", "c", { session: first.thread });
    expect(second).toMatchObject({ thread: first.thread, conversation: first.conversation });
    expect(second.id).not.toBe(first.id);
    const other = await work("另一件事", "d", { sessionTitle: "另一件事" });
    expect(other.thread).not.toBe(first.thread);
    expect(other.conversation).not.toBe(first.conversation);
    // Compaction keeps a session within its model's window: a full one carries on.
    await manager.threads.update(first.thread!, (thread) => {
      thread.contextFill = 0.8;
    });
    expect((await work("再查 C", "e", { session: first.thread })).conversation).toBe(first.conversation);
    expect(await create.execute({ agent: "资料", instruction: "查", timeLimitMinutes: 10 }, execution("f"))).toMatchObject({
      ok: false,
      error: { code: "task_session_choice" },
    });
    expect(await create.execute({ agent: "资料", session: first.id, instruction: "查", timeLimitMinutes: 10 }, execution("g"))).toMatchObject({
      ok: false,
      error: { code: "task_session_unknown" },
    });
    expect(await manager.threads.list()).toHaveLength(2);
  } finally {
    await manager.stop();
  }
});

it("gives a 子 bot every tool when it names none, else the named ones with the computer's, and changes or removes it", async () => {
  const { path, manager, create, configure, requests, settled } = await harness([
    { status: "succeeded", result: "查完了" },
    { status: "succeeded", result: "又查完了" },
  ]);
  try {
    await configure.execute({ name: "资料", duty: "查资料写总结" }, execution("a"));
    const all = (await create.execute({ sessionTitle: "工作", agent: "资料", instruction: "查一下", timeLimitMinutes: 10 }, execution("b"))) as { id: string };
    await settled(all.id);
    expect(requests[0]!.tools).toEqual(expect.arrayContaining(["computer_exec", "bash", "gmail_send", "read_file", "edit_file"]));
    await configure.execute({ name: "资料", tools: ["bash"] }, execution("b2"));
    const named = (await create.execute({ sessionTitle: "工作", agent: "资料", instruction: "再查", timeLimitMinutes: 10 }, execution("b3"))) as { id: string };
    await settled(named.id);
    // Whether a computer tool is there at all is the computer's: the workspace offers none to a 子 bot without one.
    expect(requests[1]!.tools).toEqual(expect.arrayContaining(["bash", "computer_exec"]));
    expect(requests[1]!.tools).not.toContain("gmail_send");
    expect(requests[1]!.tools).not.toContain("edit_file");
    // Changing it keeps what was not named; null takes the computer away again.
    expect(await configure.execute({ name: "资料", computer: COMPUTER }, execution("c"))).toMatchObject({
      duty: "查资料写总结",
      tools: ["bash"],
      computer: COMPUTER,
    });
    expect(await configure.execute({ name: "资料", computer: null }, execution("d"))).not.toHaveProperty("computer");
    await manager.memory.write("资料", "先看官方文档。");
    const groups = groupsOf({ g1: ["资料"] });
    manager.useGroups(groups);
    expect(await configure.execute({ name: "资料", remove: true }, execution("e"))).toEqual({ name: "资料", removed: true });
    // It leaves the bot groups it was in.
    expect(groups.leave.mock.calls).toEqual([["资料"]]);
    expect(await manager.agents.list()).toEqual([]);
    await expect(readFile(join(path, "agents", `${encodeURIComponent("资料")}.md`), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await manager.stop();
  }
});

it("runs a session's next round with only the new work, and keeps its lessons", async () => {
  const { path, manager, requests, create, configure, settled } = await harness([
    { call: { name: "task_lessons", input: { text: "激活入口在设置页；重置后额度栏显示 0。" } } },
    { status: "succeeded", result: "已激活", artifacts: ["workspace:///before.png"] },
    { status: "succeeded", result: "重置后又激活了", artifacts: ["workspace:///after.png"] },
  ]);
  try {
    await configure.execute({ name: "agy 管家", duty: "照看 agy 账号的激活和额度", tools: ["computer_exec"], computer: COMPUTER }, execution("0"));
    const first = (await create.execute({ sessionTitle: "激活 agy", agent: "agy 管家", instruction: "激活 agy", timeLimitMinutes: 10 }, execution("a"))) as {
      id: string;
    };
    await settled(first.id);
    expect(requests[0]!.system).not.toContain("之前的任务记下的经验");
    expect(await readFile(join(path, "agents", `${encodeURIComponent("agy 管家")}.md`), "utf8")).toBe("激活入口在设置页；重置后额度栏显示 0。\n");

    const session = (await manager.store.get(first.id))!.thread;
    const second = (await create.execute({ session, agent: "agy 管家", instruction: "它被重置了，再激活一次", timeLimitMinutes: 15 }, execution("b"))) as {
      id: string;
    };
    await settled(second.id);
    // Written mid-task: on disk at once; the session keeps the prompt it started with until its next compaction.
    expect(requests[1]!.system).not.toContain("激活入口在设置页");
    expect(requests[2]!.system).toBe(requests[0]!.system);
    // The earlier round is in the session; the next one adds the new work, not the first delegation again.
    expect(requests[2]!.messages).toContain("已激活");
    expect(requests[2]!.messages.match(/激活 agy/g)).toHaveLength(1);
    expect(requests[2]!.messages).toContain("主对话的新要求：它被重置了，再激活一次");
    expect(await manager.store.get(second.id)).toMatchObject({ result: "重置后又激活了", timeLimitMinutes: 15, artifacts: ["workspace:///after.png"] });
    expect(await manager.store.get(first.id)).toMatchObject({ result: "已激活" });
    expect(await manager.memory.read("agy 管家")).toBe("激活入口在设置页；重置后额度栏显示 0。");
  } finally {
    await manager.stop();
  }
});

// User, 2026-12-20: six bots said they could only overwrite their lessons, never read or change part of them.
it("lets a bot read its lessons and change one passage of them", async () => {
  const { manager, requests, create, configure, settled } = await harness([
    { call: { name: "task_lessons", input: {} } },
    { call: { name: "task_lessons", input: { replace: "设置页", text: "账号页" } } },
    { call: { name: "task_lessons", input: { replace: "不存在的一段" } } },
    { call: { name: "task_lessons", input: { replace: "\n旧的坑：登录要验证码。" } } },
    { status: "succeeded", result: "改好了" },
  ]);
  try {
    await configure.execute({ name: "记事", duty: "记经验", tools: ["computer_exec"], computer: COMPUTER }, execution("0"));
    await manager.memory.write("记事", "激活入口在设置页。\n旧的坑：登录要验证码。");
    const task = (await create.execute({ sessionTitle: "记", agent: "记事", instruction: "整理经验", timeLimitMinutes: 10 }, execution("a"))) as { id: string };
    await settled(task.id);
    expect(requests[1]!.messages).toMatch(/激活入口在设置页。.+旧的坑：登录要验证码。/);
    expect(requests[3]!.messages).toContain("经验里没有原样出现 replace 的内容");
    expect(await manager.memory.read("记事")).toBe("激活入口在账号页。");
  } finally {
    await manager.stop();
  }
});

it("queues a round behind its session's round under way, runs another session alongside, and renames or archives a session", async () => {
  const { manager, create, status, configure } = await harness([{ status: "succeeded", result: "内存够" }]);
  const sessions = (manager.plugin(origin).tools as AgentTool[]).find((tool) => tool.name === "task_session")!;
  try {
    await configure.execute({ name: "运维", duty: "服务器上的运维", tools: ["computer_exec", "bash"], computer: COMPUTER }, execution("0"));
    const thread = await manager.threads.create("运维", "装 komari");
    // Its round under way never finishes while the next comes in.
    const { record: busy } = await manager.store.create({ ...origin, key: "busy", kind: "task", agent: "运维", instruction: "装 komari", thread: thread.id });
    await manager.store.update(busy.id, (row) => {
      row.status = "running";
    });
    const next = (await create.execute({ session: thread.id, agent: "运维", instruction: "看磁盘", timeLimitMinutes: 10 }, execution("a"))) as { id: string };
    const other = (await create.execute({ sessionTitle: "看内存", agent: "运维", instruction: "看内存", timeLimitMinutes: 10 }, execution("b"))) as {
      id: string;
    };
    await waitForTask(async () => expect((await manager.store.get(other.id))?.status).toBe("succeeded"));
    expect((await manager.store.get(next.id))?.status).toBe("queued");
    expect(await status.execute({ id: thread.id }, execution("s"))).toMatchObject({ id: thread.id, title: "装 komari", state: "正在做" });
    expect(((await status.execute({ id: thread.id }, execution("s2"))) as { rounds: unknown[] }).rounds).toHaveLength(2);
    expect(await sessions.execute({ id: thread.id, title: "装监控" }, execution("d"))).toEqual({ id: thread.id, title: "装监控" });
    expect(await sessions.execute({ id: thread.id }, execution("c"))).toMatchObject({ ok: false, error: { code: "task_session_change" } });
    // Archived, a session is kept whole and left out of the list; carrying it on brings it back.
    const done = (await manager.store.get(other.id))!.thread!;
    expect(await sessions.execute({ id: done, archived: true }, execution("e"))).toEqual({ id: done, archived: true });
    const listed = async () =>
      ((await status.execute({}, execution("l"))) as { agents: { sessions?: { id: string }[] }[] }).agents[0]!.sessions!.map((row) => row.id);
    expect(await listed()).toEqual([thread.id]);
    expect(await status.execute({ id: done }, execution("s3"))).toMatchObject({ id: done, archived: true, rounds: [{ id: other.id }] });
    expect((await manager.threads.list()).map((row) => row.title).sort()).toEqual(["看内存", "装监控"].sort());
    await create.execute({ session: done, agent: "运维", instruction: "再看看", timeLimitMinutes: 10 }, execution("f"));
    expect(await manager.threads.get(done)).not.toHaveProperty("archivedAt");
    expect(await listed()).toContain(done);
  } finally {
    await manager.stop();
  }
});

it("marks a session opened in a group's conversation with that group", async () => {
  const { manager, create, configure, status, settled } = await harness([{ status: "succeeded", result: "好" }]);
  try {
    manager.useGroups({ ...groupsOf({ g1: ["资料"] }), of: async (channel: string) => (channel === origin.channel ? "g1" : undefined) });
    await configure.execute({ name: "资料", duty: "查资料", tools: ["bash"] }, execution("a"));
    const task = (await create.execute({ sessionTitle: "查资料", agent: "资料", instruction: "查", timeLimitMinutes: 10 }, execution("b"))) as { id: string };
    await settled(task.id);
    expect(await manager.threads.list()).toMatchObject([{ agent: "资料", title: "查资料", group: "g1" }]);
    expect(await status.execute({}, execution("s"))).toMatchObject({
      agents: [{ name: "资料", sessions: [{ title: "查资料", group: "群 g1", state: "空闲" }] }],
    });
  } finally {
    await manager.stop();
  }
});

it("titles each round with the main bot's own title", async () => {
  const { manager, create, configure, settled } = await harness([
    { status: "succeeded", result: "第一次" },
    { status: "succeeded", result: "第二次" },
  ]);
  try {
    const schema = create.inputSchema as { safeParse(value: unknown): { success: boolean } };
    expect(schema.safeParse({ agent: "资料", sessionTitle: "周报", instruction: "整理", timeLimitMinutes: 10 }).success).toBe(false);
    expect(schema.safeParse({ agent: "资料", sessionTitle: "周报", title: "x".repeat(41), instruction: "整理", timeLimitMinutes: 10 }).success).toBe(false);
    await configure.execute({ name: "资料", duty: "整理资料", tools: ["bash"] }, execution("0"));
    const first = (await create.execute(
      { agent: "资料", sessionTitle: "周报", title: "整理周报", instruction: "请在共享盘里把本周的周报整理好", timeLimitMinutes: 10 },
      execution("a"),
    )) as { id: string };
    expect(await manager.store.get(first.id)).toMatchObject({ title: "整理周报" });
    await settled(first.id);
    const session = (await manager.store.get(first.id))!.thread;
    const second = (await create.execute(
      { agent: "资料", session, title: "补充月报", instruction: "接着把月报也整理了", timeLimitMinutes: 10 },
      execution("b"),
    )) as {
      id: string;
    };
    expect(await manager.store.get(second.id)).toMatchObject({ title: "补充月报", thread: session });
    expect(await manager.store.get(first.id)).toMatchObject({ title: "整理周报" });
    await settled(second.id);
  } finally {
    await manager.stop();
  }
});

it("carries a session on from another conversation of the main bot", async () => {
  const { manager, create, configure, settled } = await harness([
    { status: "succeeded", result: "第一次" },
    { status: "succeeded", result: "第二次" },
  ]);
  try {
    await configure.execute({ name: "资料", duty: "整理资料", tools: ["bash"] }, execution("0"));
    const first = (await create.execute({ agent: "资料", sessionTitle: "整理", instruction: "整理", timeLimitMinutes: 10 }, execution("a"))) as { id: string };
    await settled(first.id);
    const { thread, conversation } = (await manager.store.get(first.id))!;
    const after = { ...origin, session: "next.jsonl" };
    const next = (manager.plugin(after).tools as AgentTool[]).find((tool) => tool.name === "task_create")!;
    const second = (await next.execute({ agent: "资料", session: thread, instruction: "接着整理", timeLimitMinutes: 10 }, execution("b"))) as { id: string };
    await settled(second.id);
    expect(await manager.store.get(second.id)).toMatchObject({ session: "next.jsonl", thread, conversation });
  } finally {
    await manager.stop();
  }
});

it("keeps the instance's 子 bot within the limit", async () => {
  const { manager, configure } = await harness([]);
  try {
    for (let index = 0; index < MAX_AGENTS; index++) await manager.agents.save(`子${index}`, { duty: "x", tools: ["bash"] });
    expect(await configure.execute({ name: "再一个", duty: "y", tools: ["bash"] }, execution("a"))).toMatchObject({
      ok: false,
      error: { code: "task_agent_limit" },
    });
  } finally {
    await manager.stop();
  }
});

it("keeps both rewrites when two tasks of one 子 bot change the lessons at once", async () => {
  const path = await mkdtemp(join(tmpdir(), "yib-agent-memory-"));
  dirs.push(path);
  const memory = new AgentMemory(path);
  await memory.write("资料", "旧经验", "");
  await memory.write("资料", "任务一的经验", "旧经验");
  await memory.write("资料", "任务二的经验", "旧经验");
  expect(await memory.read("资料")).toBe("任务一的经验\n\n任务二的经验");
});

/** The console's groups as it hands them over. */
const groupsOf = (groups: Record<string, string[]>) => ({
  get: async (id: string) => (groups[id] ? { title: `群 ${id}`, members: groups[id] } : undefined),
  of: async (_channel: string) => undefined as string | undefined,
  tell: vi.fn(async (_group: string, _word: GroupWord) => {}),
  origin: vi.fn(async (_group: string) => origin as { channel: string; session: string }),
  leave: vi.fn(async (_name: string) => {}),
});

it("answers the account holder's word in the group it was said in, and wakes no conversation with it", async () => {
  const { manager, requests, configure, create, notify, settled } = await harness([
    { status: "succeeded", result: "磁盘还剩一半", notify: true },
    { status: "succeeded", result: "日志清掉了", notify: true },
    { status: "succeeded", result: "另一个群的结果", notify: true },
    { status: "succeeded", result: "给主 bot 的结果" },
    { status: "succeeded", result: "接手后的结果" },
    { status: "succeeded", result: "新会话的结果", notify: true },
  ]);
  const said = async (group: string) => (await manager.groupLog.read(group, 10)).map((message) => [message.agent, message.from, message.text]);
  const newest = async (group: string) => (await manager.store.list(origin.channel)).find((row) => row.group === group)!;
  try {
    await configure.execute({ name: "运维", duty: "服务器上的运维", tools: ["computer_exec"], computer: COMPUTER }, execution("0"));
    const groups = groupsOf({ g1: ["运维"], g2: ["运维", "走了的"] });
    manager.useGroups(groups);
    await manager.say("g1", "@运维 查一下磁盘", "group:1");
    const first = await newest("g1");
    expect(first).toMatchObject({ agent: "运维", kind: "task", group: "g1", instruction: "@运维 查一下磁盘" });
    await settled(first.id);
    // More for the same bot in the group carries on in its session there.
    await manager.say("g1", "@运维 把旧日志清掉", "group:2");
    expect((await newest("g1")).id).toBe(first.id);
    await waitForTask(async () => expect((await manager.store.get(first.id))?.result).toBe("日志清掉了"));
    expect(requests[1]!.messages).toContain("群里的新消息：\\n主人：@运维 把旧日志清掉");
    expect((await manager.store.get(first.id))?.notification).toBe("delivered");
    const whole = [
      ["", "owner", "@运维 查一下磁盘"],
      ["运维", "agent", "磁盘还剩一半"],
      ["", "owner", "@运维 把旧日志清掉"],
      ["运维", "agent", "日志清掉了"],
    ];
    await waitForTask(async () => expect(await said("g1")).toEqual(whole));
    expect(await manager.groupLog.read("g1", 1)).toMatchObject([{ text: "日志清掉了", status: "succeeded", taskId: first.id }]);

    // Another group is another session, and shows only what was said in it. A member that is gone is not woken.
    await manager.say("g2", "@运维 看看内存", "group:3");
    const other = await newest("g2");
    expect(other.id).not.toBe(first.id);
    await settled(other.id);
    await waitForTask(async () =>
      expect(await said("g2")).toEqual([
        ["", "owner", "@运维 看看内存"],
        ["运维", "agent", "另一个群的结果"],
      ]),
    );
    expect(notify).not.toHaveBeenCalled();

    // What the main bot hands the bot is between the two: its own session, its result to the main bot, in no group.
    const main = (await create.execute({ sessionTitle: "工作", agent: "运维", instruction: "装个软件", timeLimitMinutes: 10 }, execution("m"))) as {
      id: string;
    };
    expect([first.id, other.id]).not.toContain(main.id);
    await settled(main.id);
    await waitForTask(() => expect(notify).toHaveBeenCalledOnce());
    // A group's task the main bot carries on is the main bot's from then on.
    await manager.update(first.id, "顺便看看负载", origin.channel);
    await waitForTask(async () => expect((await manager.store.get(first.id))?.result).toBe("接手后的结果"));
    await waitForTask(() => expect(notify).toHaveBeenCalledTimes(2));
    expect(await manager.store.get(first.id)).not.toHaveProperty("group");
    expect(await said("g1")).toEqual(whole);

    // A task of an archived conversation cannot run again: the group goes on in a new one, told what was said before.
    groups.origin.mockResolvedValue({ ...origin, session: "next.jsonl" });
    await manager.say("g2", "@运维 再看一次", "group:4");
    const later = await newest("g2");
    expect(later.id).not.toBe(other.id);
    await settled(later.id);
    expect(requests.at(-1)!.messages).toContain("群里之前的消息：\\n主人：@运维 看看内存");
    await expect(manager.say("没有的群", "x", "group:5")).rejects.toMatchObject({ code: "task_agent_unknown" });
  } finally {
    await manager.stop();
  }
});

/** A group whose members answer by name, whatever order they run in. */
async function chat(answer: (name: string, messages: string, turn: number) => Record<string, unknown>, groupRelays?: number | null) {
  const path = await mkdtemp(join(tmpdir(), "yib-task-group-"));
  dirs.push(path);
  const runs: { name: string; system: string; messages: string }[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      const system = options.prompt.flatMap((message) => (message.role === "system" ? [String(message.content)] : [])).join("\n");
      const name = /你是子 bot「(.+?)」/.exec(system)![1]!;
      const messages = JSON.stringify(options.prompt.filter((message) => message.role !== "system"));
      runs.push({ name, system, messages });
      const turn = runs.filter((run) => run.name === name).length;
      return report({ status: "succeeded", ...answer(name, messages, turn) }, `call-${runs.length}`) as never;
    },
  });
  const diagnostic = vi.fn();
  const manager = new Tasks(path, {
    prepare: async () => ({ config: { model, tools: workerTools } }),
    notify: async () => "delivered",
    diagnostic,
    changed: vi.fn(),
    ...(groupRelays === undefined ? {} : { groupRelays }),
  });
  await manager.start();
  for (const name of ["运维", "巡检", "写作"]) await manager.saveAgent(name, { duty: `${name}的事`, tools: ["computer_exec"] });
  const groups = groupsOf({ g1: ["主 Bot", "运维", "巡检", "写作"] });
  manager.useGroups(groups);
  const said = async () =>
    (await manager.groupLog.read("g1", 50)).map((message) => `${message.agent || "主人"}${message.to ? `→${message.to}` : ""}：${message.text}`);
  const quiet = () => waitForTask(async () => expect((await manager.store.list()).every((row) => row.status === "succeeded")).toBe(true));
  return { manager, runs, said, quiet, diagnostic, groups };
}

it("wakes those a word names, and lets one with nothing to say keep silent", async () => {
  const { manager, runs, said, quiet } = await chat((name) => ({ result: `${name}在`, notify: name !== "写作" }));
  try {
    await manager.say("g1", "@运维 @巡检 @写作 都在吗", "group:1");
    await waitForTask(() => expect(runs).toHaveLength(3));
    await quiet();
    await waitForTask(async () => expect([...(await said())].sort()).toEqual(["主人：@运维 @巡检 @写作 都在吗", "巡检：巡检在", "运维：运维在"].sort()));
    expect(runs.map((run) => run.name).sort()).toEqual(["巡检", "写作", "运维"].sort());
    expect(runs.find((run) => run.name === "运维")!.system).toContain(
      "你在群聊「群 g1」里，群里有主人，还有这些 bot：主 Bot（主 bot）、巡检（巡检的事）、写作（写作的事）",
    );
    // Named, only that one is woken.
    await manager.say("g1", "@写作 写个总结", "group:2");
    await waitForTask(() => expect(runs).toHaveLength(4));
    expect(runs[3]!.name).toBe("写作");
    // It reads what the others said meanwhile.
    expect(runs[3]!.messages).toContain("运维：运维在");
    await quiet();
  } finally {
    await manager.stop();
  }
});

it("gives a woken member the newest 20 it has not heard, and the rest a page at a time when it asks", async () => {
  const { manager, runs, quiet } = await chat((name) => ({ result: `${name}在`, notify: false }));
  try {
    // Said before, without waking anyone.
    for (let index = 0; index < 25; index++) await manager.groupLog.append("g1", { id: `group:${index}`, agent: "", from: "owner", text: `第 ${index} 条` });
    await manager.say("g1", "@运维 看看上面", "group:last");
    await waitForTask(() => expect(runs).toHaveLength(1));
    for (let index = 5; index < 25; index++) expect(runs[0]!.messages).toContain(`主人：第 ${index} 条`);
    expect(runs[0]!.messages).not.toContain("主人：第 4 条");
    const oldest = (await manager.groupLog.read("g1")).find((message) => message.text === "第 5 条")!;
    expect(runs[0]!.messages).toContain(`更早还有 5 条，要看就用 group_history，before 填 \\"${oldest.id}\\"`);
    await quiet();
    expect(await manager.groupHistory("g1", "运维", oldest.id)).toEqual({ messages: [0, 1, 2, 3, 4].map((index) => `主人：第 ${index} 条`) });
    const first = (await manager.groupLog.read("g1"))[0]!;
    expect(await manager.groupHistory("g1", "运维", first.id)).toEqual({ messages: ["（没有更早的消息了）"] });
    expect(await manager.groupHistory("g1", "运维", "nope")).toMatchObject({ status: "rejected", code: "unknown_message" });
  } finally {
    await manager.stop();
  }
});

// User, 2026-12-18: as in Grok Bot's groups, no one leads; a word naming nobody reaches every member, each deciding to speak.
it("wakes every member with a word that names nobody, and only those with something to say speak", async () => {
  const { manager, runs, said, quiet, groups } = await chat((name) => ({ result: `${name}：磁盘归我看`, notify: name === "运维" }));
  try {
    await manager.say("g1", "磁盘快满了", "group:1");
    await waitForTask(() => expect(runs).toHaveLength(3));
    expect(runs.map((run) => run.name).sort()).toEqual(["巡检", "写作", "运维"].sort());
    // The main bot hears it too, and is woken to decide as well.
    expect(groups.tell.mock.calls.map(([, word]) => [word.message.text, word.wake])[0]).toEqual(["磁盘快满了", true]);
    await quiet();
    await waitForTask(async () => expect(await said()).toEqual(["主人：磁盘快满了", "运维：运维：磁盘归我看"]));
  } finally {
    await manager.stop();
  }
});

it("wakes every member with @全体成员", async () => {
  const { manager, runs, quiet, groups } = await chat((name) => ({ result: `${name}在`, notify: false }));
  try {
    await manager.say("g1", "@全体成员 都在吗", "group:1");
    await waitForTask(() => expect(runs).toHaveLength(3));
    expect(runs.map((run) => run.name).sort()).toEqual(["巡检", "写作", "运维"].sort());
    expect(groups.tell.mock.calls.map(([, word]) => word.wake)).toEqual([true]);
    await quiet();
  } finally {
    await manager.stop();
  }
});

it("lets the main bot say something to one member privately, which only that member hears and answers privately", async () => {
  const { manager, runs, said, quiet, groups } = await chat((name) => ({ result: name === "运维" ? "@巡检 密码在保险柜" : `${name}在`, notify: true }));
  try {
    await manager.whisper("g1", "运维", { id: "w1", text: "备份密码放哪了？" });
    await waitForTask(() => expect(runs).toHaveLength(1));
    await quiet();
    expect(runs[0]!.messages).toContain("私下发给你的");
    // Its answer goes to the main bot alone and wakes it; the member it names is not woken.
    await waitForTask(async () => expect(await said()).toEqual(["主 Bot→运维：备份密码放哪了？", "运维→主 Bot：@巡检 密码在保险柜"]));
    expect(groups.tell.mock.calls.map(([, word]) => [word.message.text, word.message.to, word.wake])).toEqual([["@巡检 密码在保险柜", "主 Bot", true]]);
    // The others never read it.
    await manager.say("g1", "@巡检 在吗", "group:1");
    await waitForTask(() => expect(runs).toHaveLength(2));
    expect(runs[1]!.name).toBe("巡检");
    expect(runs[1]!.messages).not.toContain("密码");
    await quiet();
    // A word for everyone is answered for everyone again.
    await manager.say("g1", "@运维 现在呢", "group:2");
    await waitForTask(async () => expect(await said()).toContain("运维：@巡检 密码在保险柜"));
    await quiet();
    await expect(manager.whisper("g1", "没有的", { id: "w2", text: "x" })).rejects.toMatchObject({ code: "task_agent_unknown" });
  } finally {
    await manager.stop();
  }
});

it("lets the members of a group wake each other with @, each carrying on in its own session", async () => {
  const { manager, runs, said, quiet } = await chat((name, _messages, turn) => {
    if (name === "巡检") return { result: "@运维 负载是 0.3", notify: true };
    return turn === 1 ? { result: "@巡检 负载多少？", notify: true } : { result: "负载 0.3，正常。", notify: true };
  });
  try {
    await manager.say("g1", "@运维 看看服务器正不正常", "group:1");
    await waitForTask(async () =>
      expect(await said()).toEqual(["主人：@运维 看看服务器正不正常", "运维：@巡检 负载多少？", "巡检：@运维 负载是 0.3", "运维：负载 0.3，正常。"]),
    );
    await quiet();
    expect(runs.map((run) => run.name)).toEqual(["运维", "巡检", "运维"]);
    expect(runs[2]!.messages).toContain("群里的新消息：\\n巡检：@运维 负载是 0.3");
    expect(await manager.store.list()).toHaveLength(2);
  } finally {
    await manager.stop();
  }
});

// User, 2026-12-08: a task's record shows the word that woke it this time, not the group's earlier messages it read with it.
it("keeps only the waking word in a resumed member's record, while it still reads what it missed", async () => {
  const { manager, runs, quiet } = await chat((name) => ({ result: `${name}看过了`, notify: true }));
  try {
    await manager.say("g1", "@运维 看看服务器", "group:1");
    await waitForTask(() => expect(runs).toHaveLength(1));
    await quiet();
    await manager.groupLog.append("g1", { id: "group:2", agent: "", from: "owner", text: "大家晚上好" });
    await manager.say("g1", "@运维 再看一次磁盘", "group:3");
    await waitForTask(() => expect(runs).toHaveLength(2));
    await quiet();
    expect(runs[1]!.messages).toContain("大家晚上好");
    const [task] = await manager.store.list();
    expect(task!.updates).toEqual(["后续：主人：@运维 再看一次磁盘"]);
  } finally {
    await manager.stop();
  }
});

it("has the main bot in a group speak from its own conversation there, which hears every word and wakes the members it names", async () => {
  const path = await mkdtemp(join(tmpdir(), "yib-task-group-main-"));
  dirs.push(path);
  const offered: string[][] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      offered.push(callableTools(options));
      return report({ status: "succeeded", result: "@凛 看过了", notify: true }, `call-${offered.length}`) as never;
    },
  });
  const manager = new Tasks(path, {
    prepare: async () => ({ config: { model, tools: workerTools } }),
    notify: vi.fn(async () => "delivered" as const),
    diagnostic: vi.fn(),
    changed: vi.fn(),
  });
  await manager.start();
  try {
    const soul = "# 身份\n某人";
    manager.useCharacters(
      characters(path, "rin", [
        { id: "rin", name: "凛", about: "某人", soul },
        { id: "ed", name: "小编", about: "某人", soul },
      ]),
    );
    const groups = groupsOf({ g1: ["凛", "小编"] });
    manager.useGroups(groups);
    const told = () => groups.tell.mock.calls.map(([group, word]) => [group, word.message.text, word.wake]);
    await manager.say("g1", "@凛 在吗", "m1");
    expect(told()).toEqual([["g1", "@凛 在吗", true]]);
    expect(await manager.store.list()).toEqual([]);
    // What it says there wakes whom it names, and the answer comes back to it.
    await manager.spoke("g1", { id: "s1", text: "好呀\n@小编 看一下磁盘" });
    await waitForTask(() => expect(told()).toHaveLength(2));
    expect(told()[1]).toEqual(["g1", "@凛 看过了", true]);
    expect(await manager.store.list()).toMatchObject([{ agent: "小编", group: "g1", title: "@小编 看一下磁盘" }]);
    // A 普通 bot has every kind of tool in a group, and none of the main bot's.
    expect(offered[0]).toEqual(expect.arrayContaining(["computer_exec", "bash", "gmail_send"]));
    expect(offered[0]).not.toContain("task_agent");
    // A word for another is only heard.
    await manager.say("g1", "@小编 再看看", "m2");
    expect(told()).toContainEqual(["g1", "@小编 再看看", false]);
    // One that names nobody is for the main bot.
    await manager.say("g1", "在吗", "m3");
    expect(told()).toContainEqual(["g1", "在吗", true]);
    // Handed over from the private chat, the one in the group takes it on, or hears whom it was given to.
    await manager.spoke("g1", { id: "s2", text: "写个周报" }, { handed: true });
    expect(told()).toContainEqual(["g1", "写个周报", true]);
    await manager.spoke("g1", { id: "s3", text: "@小编 写个月报" }, { handed: true });
    expect(told()).toContainEqual(["g1", "@小编 写个月报", false]);
    await waitForTask(async () => expect((await manager.store.list()).every((row) => row.status === "succeeded")).toBe(true));
    expect((await manager.groupLog.read("g1", 10)).slice(0, 3)).toMatchObject([{ from: "owner" }, { id: "s1", agent: "凛" }, { agent: "小编" }]);
    expect((await manager.bots(origin.channel)).map((bot) => bot.name)).toEqual(["小编"]);
    // It cannot be reached: the group says so.
    // Only this word fails: a report still on its way to the main bot must not take the failure.
    groups.tell.mockImplementation(async (_group, word) => {
      if (word.message.id === "m4") throw new Error("offline");
    });
    await manager.say("g1", "@凛 还在吗", "m4");
    expect((await manager.groupLog.read("g1", 50)).at(-1)).toMatchObject({ agent: "凛", status: "failed" });
  } finally {
    await manager.stop();
  }
});

it("names a task after the line that asks its bot for something", () => {
  expect(askedLine("好呀\n@运维 看一下磁盘", "运维")).toBe("@运维 看一下磁盘");
  expect(askedLine("看一下磁盘\n急", "运维")).toBe("看一下磁盘");
});

it("takes a repeated word of the account holder once, and marks a run in a group as work only when it uses a tool", async () => {
  const path = await mkdtemp(join(tmpdir(), "yib-task-group-work-"));
  dirs.push(path);
  let call = 0;
  const bash = {
    stream: convertArrayToReadableStream([
      { type: "stream-start", warnings: [] },
      { type: "tool-call", toolCallId: "bash-1", toolName: "bash", input: "{}" },
      { type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage },
    ] as never),
  };
  const model = new MockLanguageModelV3({
    doStream: async () => (++call === 2 ? bash : report({ status: "succeeded", result: `第 ${call} 次`, notify: true }, `call-${call}`)) as never,
  });
  const manager = new Tasks(path, { prepare: async () => ({ config: { model, tools: workerTools } }), notify: vi.fn(), diagnostic: vi.fn(), changed: vi.fn() });
  await manager.start();
  try {
    await manager.saveAgent("写作", { duty: "文章", tools: ["bash"] });
    manager.useGroups(groupsOf({ g1: ["写作"] }));
    const said = async (count: number) => waitForTask(async () => expect(await manager.groupLog.read("g1", 10)).toHaveLength(count));
    await manager.say("g1", "@写作 在吗", "m1");
    await said(2);
    await manager.say("g1", "@写作 在吗", "m1");
    expect(await manager.groupLog.read("g1", 10)).toMatchObject([{ id: "m1", from: "owner" }, { from: "agent" }]);
    expect(call).toBe(1);
    expect((await manager.store.list())[0]!.workedAt).toBeUndefined();
    expect(manager.groupLog.revision("g1")).toBe(2);
    await manager.say("g1", "@写作 写一份", "m2");
    await said(4);
    expect((await manager.store.list())[0]).toMatchObject({ workedAt: expect.any(Number), title: "@写作 写一份" });
    // Talk after the work does not rename it.
    await manager.say("g1", "@写作 谢谢", "m3");
    await said(6);
    expect((await manager.store.list())[0]).toMatchObject({ title: "@写作 写一份", asked: "@写作 谢谢" });
  } finally {
    await manager.stop();
  }
});

it("has a member answer in the group before it gets to work, and report the result after", async () => {
  const path = await mkdtemp(join(tmpdir(), "yib-task-group-say-"));
  dirs.push(path);
  const requests: string[][] = [];
  const steps = [
    { call: { name: "group_say", input: { text: "收到，我先看看磁盘" } } },
    { call: { name: "bash", input: {} } },
    { status: "succeeded", result: "磁盘还剩 40%", notify: true },
  ];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      requests.push(callableTools(options));
      return report(steps[requests.length - 1]!, `call-${requests.length}`) as never;
    },
  });
  const manager = new Tasks(path, { prepare: async () => ({ config: { model, tools: workerTools } }), notify: vi.fn(), diagnostic: vi.fn(), changed: vi.fn() });
  await manager.start();
  try {
    await manager.saveAgent("运维", { duty: "服务器", tools: ["bash"] });
    manager.useGroups(groupsOf({ g1: ["运维"] }));
    await manager.say("g1", "@运维 查一下磁盘", "m1");
    await waitForTask(async () => expect(await manager.groupLog.read("g1", 10)).toHaveLength(3));
    expect(await manager.groupLog.read("g1", 10)).toMatchObject([
      { from: "owner" },
      { agent: "运维", from: "agent", text: "收到，我先看看磁盘" },
      { agent: "运维", from: "agent", text: expect.stringContaining("磁盘还剩 40%"), status: "succeeded" },
    ]);
    const [task] = await manager.store.list();
    expect(task!.saidAt).toBeGreaterThanOrEqual(task!.startedAt!);
    expect(requests[0]).toContain("group_say");
  } finally {
    await manager.stop();
  }
});

it("ends a round of members waking each other at the limit, until the account holder speaks again", async () => {
  const { manager, runs, said, quiet } = await chat((name) => ({ result: name === "运维" ? "@巡检 到你" : "@运维 到你", notify: true }), 3);
  try {
    await manager.say("g1", "@运维 开始", "group:1");
    // Four bots in a row, each a run of its own.
    await waitForTask(async () => expect(await said()).toHaveLength(5), { timeout: 5000 });
    await quiet();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(runs).toHaveLength(4);
    expect(runs[2]!.messages).not.toContain("接力已经用完");
    expect(runs[3]!.messages).toContain("接力已经用完");
    await manager.say("g1", "@运维 再来", "group:2");
    await waitForTask(() => expect(runs).toHaveLength(8));
    await quiet();
  } finally {
    await manager.stop();
  }
});

it("lets members wake each other as often as they like when the setting says 不限", async () => {
  const { manager, runs, quiet } = await chat(
    (name, _messages, turn) => (turn > 12 ? { result: "完了", notify: true } : { result: name === "运维" ? "@巡检 到你" : "@运维 到你", notify: true }),
    null,
  );
  try {
    await manager.say("g1", "@运维 开始", "group:1");
    await waitForTask(() => expect(runs.length).toBeGreaterThanOrEqual(25), { timeout: 20_000 });
    await quiet();
    expect(runs.some((run) => run.messages.includes("接力已经用完"))).toBe(false);
  } finally {
    await manager.stop();
  }
});

/** A group with one member, 运维, whose work runs behind the host's tool boundary as it does in Core. */
async function boundGroup(step: (request: number, tools: string[]) => unknown[]) {
  const path = await mkdtemp(join(tmpdir(), "yib-task-bound-"));
  dirs.push(path);
  const offered: string[][] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      offered.push(callableTools(options));
      const parts = step(offered.length, offered.at(-1)!);
      return { stream: convertArrayToReadableStream([{ type: "stream-start", warnings: [] }, ...parts] as never) } as never;
    },
  });
  const manager = new Tasks(path, {
    prepare: async (record) => ({
      modelLimit: 100_000,
      config: { model, tools: workerTools, toolBoundary: runtimeToolBoundary({ platform: "web", kind: "group" }, record.kind, WORKER_TOOLS) },
    }),
    notify: async () => "delivered",
    diagnostic: vi.fn(),
    changed: vi.fn(),
  });
  await manager.start();
  await manager.saveAgent("运维", { duty: "服务器", tools: ["bash"] });
  manager.useGroups(groupsOf({ g1: ["主 Bot", "运维"] }));
  const ended = () =>
    waitForTask(async () => expect((await manager.store.list()).every((row) => row.status !== "queued" && row.status !== "running")).toBe(true));
  return { manager, offered, ended };
}

const call = (toolName: string, input: unknown, inputTokens = 1) => [
  { type: "tool-call", toolCallId: `${toolName}-${Math.random()}`, toolName, input: JSON.stringify(input) },
  {
    type: "finish",
    finishReason: { unified: "tool-calls", raw: "tool-calls" },
    usage: { ...usage, inputTokens: { ...usage.inputTokens, total: inputTokens } },
  },
];

it("pages a group's history with every message whole", () => {
  const long = "长".repeat(5000);
  const page = historyPage([{ id: "m1", at: 1, agent: "", from: "owner", text: long }], "运维");
  expect(page?.messages).toEqual([`主人：${long}`]);
});

it("pages long messages so a page stays under a tool result's limit, its paging line first", () => {
  const log = Array.from({ length: 30 }, (_, index) => ({ id: `m${index}`, at: index, agent: "", from: "owner" as const, text: "长".repeat(3000) }));
  const page = historyPage(log, "运维")!;
  const shown = page.messages.length - 1;
  expect(shown).toBeGreaterThan(0);
  expect(shown).toBeLessThan(20);
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(24 * 1024);
  const first = `m${30 - shown}`;
  expect(page.messages[0]).toBe(`（更早还有 ${30 - shown} 条，要看就用 group_history，before 填 "${first}"）`);
  // That ID pages on; a message longer than a page still comes whole, alone.
  expect(historyPage(log, "运维", first)!.messages[0]).toContain(`before 填 "m${30 - 2 * shown}"`);
  const huge = [...log, { id: "big", at: 99, agent: "", from: "owner" as const, text: "长".repeat(16000) }];
  expect(historyPage(huge, "运维")!.messages.at(-1)).toBe(`主人：${"长".repeat(16000)}`);
  expect(historyPage(log, "运维", "4d1f7b2e-0000-4000-8000-000000000000")).toBeUndefined();
});

it("keeps a member's own tools behind the host's boundary", async () => {
  const { manager, offered, ended } = await boundGroup((request) =>
    request === 1 ? call("group_history", {}) : call("task_report", { status: "succeeded", result: "磁盘够用", notify: true }),
  );
  try {
    await manager.say("g1", "@运维 看下磁盘", "group:1");
    await ended();
    expect(offered[0]).toEqual(expect.arrayContaining(["task_report", "task_lessons", "task_history", "group_say", "group_history"]));
    expect(offered[0]).not.toContain("task_checkpoint");
    expect((await manager.store.list())[0]).toMatchObject({ status: "succeeded", result: "磁盘够用" });
  } finally {
    await manager.stop();
  }
});

it("says in the group only that a member's work failed, never what it wrote without reporting", async () => {
  const { manager, ended } = await boundGroup(() => [
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: "我的底牌是狼人" },
    { type: "text-end", id: "t" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
  ]);
  try {
    await manager.say("g1", "@运维 你是什么身份", "group:1");
    await ended();
    const [task] = await manager.store.list();
    expect(task).toMatchObject({ status: "failed" });
    expect(task!.result).toContain("task_worker_report_missing");
    // The group hears of the failure after the task is saved as failed.
    const log = await waitForTask(async () => {
      const text = JSON.stringify(await manager.groupLog.read("g1"));
      expect(text).toContain("task_worker_report_missing");
      return text;
    });
    expect(log).not.toContain("底牌");
  } finally {
    await manager.stop();
  }
});

it("reads whom a word in a group is for", () => {
  expect(mentioned("@运维 @运维二组 一起查", ["运维", "运维二组"])).toEqual(["运维", "运维二组"]);
  expect(mentioned("@运维二组 查", ["运维", "运维二组"])).toEqual(["运维二组"]);
  expect(mentioned("写信给 me@bot.com，看 @botany", ["bot"])).toEqual([]);
  expect(mentioned("让@bot看看", ["bot"])).toEqual(["bot"]);
  expect(mentioned("查一下", ["运维"])).toEqual([]);
});

it("has a new bot choose its default model, which its work starts and resumes on", async () => {
  const path = await mkdtemp(join(tmpdir(), "yib-task-bot-model-"));
  dirs.push(path);
  let choices = ["p:one", "p:two", "p:three"];
  const used: (string | undefined)[] = [];
  let turn = 0;
  const model = new MockLanguageModelV3({ doStream: async () => report({ status: "succeeded", result: "好了" }, `m${++turn}`) as never });
  const manager = new Tasks(path, {
    modelChoices: () => choices,
    prepare: async (record) => {
      used.push(record.modelRef);
      return { config: { model, tools: workerTools } };
    },
    notify: async () => "delivered",
    diagnostic: vi.fn(),
    changed: vi.fn(),
  });
  await manager.start();
  const tools = manager.plugin(origin).tools as AgentTool[];
  const configure = tools.find((tool) => tool.name === "task_agent")!;
  const create = tools.find((tool) => tool.name === "task_create")!;
  const delegate = async (agent: string, call: string, extra: object = {}) => {
    const task = (await create.execute({ sessionTitle: "工作", agent, instruction: "写", timeLimitMinutes: 10, ...extra }, execution(call))) as { id: string };
    await waitForTask(async () => expect((await manager.store.get(task.id))?.status).toBe("succeeded"));
    return task.id;
  };
  try {
    const bot = { name: "写作", duty: "写东西", tools: ["bash"] };
    expect(await configure.execute(bot, execution("a"))).toMatchObject({ error: { code: "task_agent_model_required" } });
    await expect(manager.saveAgent("写作", { duty: "x", tools: ["bash"], model: "p:gone" })).rejects.toMatchObject({ code: "task_model_not_allowed" });
    expect(await configure.execute({ ...bot, model: "p:two" }, execution("b"))).toMatchObject({ name: "写作", model: "p:two" });
    const first = await delegate("写作", "c");
    await manager.saveAgent("写作", { model: "p:three" });
    const session = (await manager.store.get(first))!.thread!;
    expect((await manager.store.get(await delegate("写作", "d", { sessionTitle: undefined, session })))!.thread).toBe(session);
    // One task can ask for another; a default no longer offered gives way to the first.
    await delegate("写作", "e", { model: "p:one" });
    choices = ["p:one", "p:two"];
    await manager.saveAgent("别的", { duty: "y", tools: ["bash"], model: "p:two" });
    choices = ["p:one"];
    await delegate("别的", "f");
    expect(used).toEqual(["p:two", "p:three", "p:one", "p:one"]);
    // With one model there is nothing to choose.
    expect(await manager.saveAgent("第三个", { duty: "z", tools: ["bash"] })).not.toHaveProperty("model");
  } finally {
    await manager.stop();
  }
});

it("tells which tools a 子 bot was given, those every worker has and its computer's included", () => {
  const has = (tools: string[], name: string) => agentHasTool({ tools }, name);
  expect(has(["search_web"], "search_web")).toBe(true);
  expect(has(["search_web"], "generate_image")).toBe(false);
  expect(has(["search_web"], "task_report")).toBe(true);
  expect(has(["search_web"], "computer_exec")).toBe(true);
  expect(has(["poe2brain-*"], "poe2brain-status")).toBe(true);
  expect(has([], "generate_image")).toBe(true);
});

it("does not resume a schedule's run", async () => {
  const { manager } = await harness([]);
  try {
    const { record: run } = await manager.store.create({ ...origin, key: "s", kind: "schedule", instruction: "心跳检查「x」" });
    await manager.store.update(run.id, (row) => {
      row.status = "succeeded";
    });
    await expect(manager.update(run.id, "再查一次", origin.channel)).rejects.toMatchObject({ code: "task_already_finished" });
    // The tool says plainly that nothing was done, for a wrong ID too (production 2026-12-23: both read as an unknown
    // outcome and were tried over and over).
    const control = manager.plugin(origin).tools!.find((tool) => tool.name === "task_control")!;
    const update = (id: string) => control.execute({ id, action: "update", instruction: "再查一次" }, { turnId: "t", toolCallId: id, messages: [] } as never);
    expect(await update(run.id)).toMatchObject({ error: { code: "task_already_finished" }, executionStatus: "not_started", changed: false });
    expect(await update("00000000-0000-4000-8000-000000000000")).toMatchObject({ error: { code: "task_not_found" }, executionStatus: "not_started" });
  } finally {
    await manager.stop();
  }
});

/** The characters as roleplay keeps them, in memory. */
function characters(path: string, main: string, bots: CharacterBot[]): CharacterBots {
  return {
    main,
    list: async () => [...bots],
    create: async (name, soul) => {
      const bot = { id: `id-${name}`, name, about: soul.split("\n")[1] ?? "", soul };
      bots.push(bot);
      return bot;
    },
    write: async (id, soul) => void bots.splice(0, bots.length, ...bots.map((bot) => (bot.id === id ? { ...bot, soul } : bot))),
    remove: async (id) => void bots.splice(0, bots.length, ...bots.filter((bot) => bot.id !== id)),
    picture: async () => {},
    saved: async () => {},
    folder: (id) => join(path, "characters", id),
  };
}

it("sets a bot's avatar from a picture of the conversation, and saves nothing when the picture cannot be worn", async () => {
  const { path, manager, configure } = await harness([]);
  try {
    const sub = (avatar: string) => ({ name: "运维", duty: "服务器", tools: ["bash"], avatar });
    // Without the console there is nowhere to keep a 子 bot's avatar.
    expect(await configure.execute(sub("asset://png"), execution("a"))).toMatchObject({ error: { code: "task_avatar_unavailable" } });
    const written: string[][] = [];
    manager.useAvatars({ write: async (name, picture) => void written.push([name, picture.mediaType]) });
    expect(await configure.execute(sub("asset://gone"), execution("b"))).toMatchObject({ error: { code: "task_avatar_unreadable" } });
    expect(await configure.execute(sub("asset://text"), execution("c"))).toMatchObject({ error: { code: "task_avatar_invalid" } });
    expect(await manager.agents.get("运维")).toBeUndefined();
    expect(await configure.execute(sub("asset://png"), execution("d"))).toMatchObject({ name: "运维", avatar: true });
    expect(written).toEqual([["运维", "image/png"]]);
    // Each new 子 bot gets a character of its own, which its result does not carry; one that runs a CLI wears its mark.
    expect((await manager.agents.get("运维"))?.look).toBe("ghost-blue");
    expect(await configure.execute({ name: "巡检", duty: "巡检", tools: ["bash"] }, execution("g"))).not.toHaveProperty("look");
    expect((await manager.agents.get("巡检"))?.look).toBe("cat-orange");
    expect(await manager.agents.save("代码", { duty: "代码", engine: "claude" })).not.toHaveProperty("look");
    expect(await manager.agents.save("代码", { look: "drop-pink" })).toMatchObject({ look: "drop-pink" });
    expect(await manager.agents.save("代码", { look: null })).not.toHaveProperty("look");

    // A 普通 bot's avatar is its reference picture; the main bot's is not set here.
    const pictures: string[][] = [];
    manager.useCharacters({
      ...characters(path, "rin", [{ id: "rin", name: "凛", about: "", soul: "# 身份\n凛" }]),
      picture: async (id, picture) => void pictures.push([id, picture.mediaType]),
    });
    expect(await configure.execute({ name: "小编", type: "bot", persona: "# 身份\n编辑", avatar: "asset://png" }, execution("e"))).toEqual({
      name: "小编",
      type: "bot",
      avatar: true,
    });
    expect(await configure.execute({ name: "凛", avatar: "asset://png" }, execution("f"))).toMatchObject({ error: { code: "task_character_main" } });
    expect(pictures).toEqual([["id-小编", "image/png"]]);
  } finally {
    await manager.stop();
  }
});

// User, 2026-12-02: a 普通 bot has the main bot's files and can become it; the main bot makes them and hands them work too.
it("lets the main bot make a 普通 bot and hand it work, with its SOUL and AGENTS, lessons there, and every tool of the task", async () => {
  const { path, manager, requests, instructions, create, configure, status, settled } = await harness([
    { call: { name: "task_lessons", input: { text: "周报模板在共享盘。" } } },
    { status: "succeeded", result: "写好了" },
    { status: "succeeded", result: "又写好了" },
  ]);
  try {
    const persona = "# 身份\n负责写周报的编辑";
    expect(await configure.execute({ name: "小编", type: "bot", persona }, execution("a"))).toMatchObject({ error: { code: "task_character_unavailable" } });
    const bots: CharacterBot[] = [{ id: "rin", name: "凛", about: "高中生", soul: "# 身份\n高中生" }];
    const release = manager.useCharacters(characters(path, "rin", bots));
    expect(await configure.execute({ name: "小编", type: "bot" }, execution("b"))).toMatchObject({ error: { code: "task_character_config" } });
    expect(await configure.execute({ name: "小编", type: "bot", persona, tools: ["bash"] }, execution("c"))).toMatchObject({
      error: { code: "task_character_config" },
    });
    expect(await configure.execute({ name: "小编", type: "bot", persona, duty: "先列提纲" }, execution("d"))).toEqual({ name: "小编", type: "bot" });
    expect(await instructions.read("id-小编")).toBe("先列提纲");
    // A 子 bot cannot take its name, and the main bot hands itself nothing.
    expect(await manager.saveAgent("小编", { duty: "x", tools: ["bash"] }).catch((error: { code: string }) => error.code)).toBe("task_agent_name_taken");
    expect(await create.execute({ sessionTitle: "工作", agent: "凛", instruction: "写周报", timeLimitMinutes: 10 }, execution("e"))).toMatchObject({
      error: { code: "task_character_main" },
    });
    expect(await status.execute({}, execution("s"))).toMatchObject({ agents: [{ name: "小编", type: "bot", duty: "负责写周报的编辑" }] });
    const task = (await create.execute({ sessionTitle: "工作", agent: "小编", instruction: "写周报", timeLimitMinutes: 10 }, execution("f"))) as { id: string };
    await settled(task.id);
    expect(requests[0]!.system).toContain("你是「小编」，这次在后台做事");
    expect(requests[0]!.system).toContain("负责写周报的编辑\n你做事的约定（AGENTS.md）：\n先列提纲");
    expect(requests[0]!.tools).toContain("computer_exec");
    // What it learned is the 经验 section of its AGENTS.md, after the conventions it was given.
    await waitForTask(async () =>
      expect(await readFile(join(path, "characters", "id-小编", "AGENTS.md"), "utf8")).toBe("先列提纲\n\n## 经验\n\n周报模板在共享盘。\n"),
    );
    // Its next round in the same session.
    const session = (await manager.store.get(task.id))!.thread;
    const again = (await create.execute({ session, agent: "小编", instruction: "再写一份", timeLimitMinutes: 10 }, execution("g"))) as { id: string };
    expect(again.id).not.toBe(task.id);
    await settled(again.id);
    // Its session keeps the prompt it started with; the lessons are there from its next session or compaction on.
    expect(requests[2]!.system).toBe(requests[0]!.system);
    expect(await configure.execute({ name: "小编", persona: "# 身份\n主编" }, execution("h"))).toEqual({ name: "小编", type: "bot" });
    expect(bots.find((bot) => bot.name === "小编")!.soul).toBe("# 身份\n主编");
    // It can be removed too, which takes it out of its groups; the main bot cannot.
    const groups = groupsOf({ g1: ["小编"] });
    manager.useGroups(groups);
    expect(await configure.execute({ name: "凛", remove: true }, execution("i"))).toMatchObject({ error: { code: "task_character_main" } });
    expect(await configure.execute({ name: "小编", remove: true }, execution("j"))).toEqual({ name: "小编", removed: true });
    expect(bots.map((bot) => bot.name)).toEqual(["凛"]);
    expect(groups.leave.mock.calls).toEqual([["小编"]]);
    release();
    expect(await manager.bots()).toEqual([]);
    expect(await manager.threads.list()).toEqual([]);
  } finally {
    await manager.stop();
  }
});
