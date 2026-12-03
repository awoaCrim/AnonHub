import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AgentTool } from "@yesimbot/agent-runtime";
import { MockLanguageModelV3, convertArrayToReadableStream } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";

import { AgentMemory, MAX_AGENTS, type CharacterBot, type CharacterBots } from "../src/tasks/agents.js";
import { Tasks } from "../src/tasks/manager.js";

// User, 2026-12-01: work resumes on the session of who did it before, with the lessons kept. User, 2026-12-02: these are
// 子 bot of the whole instance, configured by the main bot (duty, persona, tools, computer); they never speak to the user.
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

const COMPUTER = "0b0d6c4e-6a53-4d6e-9f3b-2f3a8f0f8a11";
const workerTools = ["computer_exec", "bash", "gmail_send"].map(
  (name) =>
    ({
      name,
      description: name,
      executionKind: name === "gmail_send" ? "service" : name === "bash" ? "content" : "computer",
      inputSchema: z.object({}),
      execute: async () => ({}),
    }) as never as AgentTool,
);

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
        tools: (options.tools ?? []).map((tool) => tool.name),
      });
      return report(reports[requests.length - 1]!, `call-${requests.length}`) as never;
    },
  });
  const notify = vi.fn(async () => "delivered" as const);
  const conventions = new Map<string, string>();
  const manager = new Tasks(path, {
    prepare: async () => ({ config: { model, tools: workerTools } }),
    computers: async () => [{ id: COMPUTER, name: "办公室的电脑" }],
    notify,
    diagnostic: vi.fn(),
    changed: vi.fn(),
    instructions: { read: async (character) => conventions.get(character) ?? "", write: async (text, character) => void conventions.set(character, text) },
  });
  await manager.start();
  const tools = manager.plugin(origin).tools as AgentTool[];
  const create = tools.find((tool) => tool.name === "task_create")!;
  const status = tools.find((tool) => tool.name === "task_status")!;
  const configure = tools.find((tool) => tool.name === "task_agent")!;
  const settled = async (id: string) => vi.waitFor(async () => expect((await manager.store.get(id))?.status).toBe("succeeded"));
  return { path, manager, requests, conventions, notify, create, status, configure, settled };
}

it("lets the main bot configure a 子 bot, and delegates only to one that exists", async () => {
  const { manager, create, status, configure, settled, requests } = await harness([{ status: "succeeded", result: "额度正常" }]);
  try {
    expect(await create.execute({ agent: "agy 管家", kind: "computer", instruction: "看额度", timeLimitMinutes: 10 }, execution("a"))).toMatchObject({
      ok: false,
      error: { code: "task_agent_unknown" },
    });
    // A new one needs its duty and its tools.
    expect(await configure.execute({ name: "agy 管家", duty: "照看 agy 账号的激活和额度" }, execution("b"))).toMatchObject({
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
    const task = (await create.execute({ agent: "agy 管家", kind: "computer", instruction: "看额度", timeLimitMinutes: 10 }, execution("e"))) as { id: string };
    expect(await manager.store.get(task.id)).toMatchObject({ agent: "agy 管家", kind: "computer" });
    expect(await status.execute({}, execution("s"))).toMatchObject({
      agents: [{ name: "agy 管家", duty: "照看 agy 账号的激活和额度", tools: ["computer_exec"], computer: COMPUTER, taskId: task.id }],
    });
    await settled(task.id);
    expect(requests[0]!.system).toContain(
      "你是子 bot「agy 管家」，负责：照看 agy 账号的激活和额度\n你的人设（只影响做事的方式和报告的语气，不改变任务范围）：\n话少，只报结论。",
    );
    // Of what a computer task offers it gets the tools it was given, its report and the reader of its own long outputs.
    expect(requests[0]!.tools.sort()).toEqual(["computer_exec", "read_tool_output", "task_checkpoint", "task_report"]);
    // The same 子 bot serves every conversation, each with its own session.
    const elsewhere = manager.plugin({ channel: "channel-b", session: "first.jsonl" }).tools as AgentTool[];
    expect(await elsewhere.find((tool) => tool.name === "task_status")!.execute({}, execution("t"))).toMatchObject({ agents: [{ name: "agy 管家" }] });
    expect((await manager.agents.get("agy 管家"))?.sessions).toEqual({ [origin.channel]: task.id });
  } finally {
    await manager.stop();
  }
});

it("refuses computer work for a 子 bot without a computer, and removes one with its lessons", async () => {
  const { path, manager, create, configure } = await harness([]);
  try {
    await configure.execute({ name: "资料", duty: "查资料写总结", tools: ["bash"] }, execution("a"));
    expect(await create.execute({ agent: "资料", kind: "computer", instruction: "开浏览器", timeLimitMinutes: 10 }, execution("b"))).toMatchObject({
      ok: false,
      error: { code: "task_agent_no_computer" },
    });
    // Changing it keeps what was not named; null takes the computer away again.
    expect(await configure.execute({ name: "资料", computer: COMPUTER }, execution("c"))).toMatchObject({
      duty: "查资料写总结",
      tools: ["bash"],
      computer: COMPUTER,
    });
    expect(await configure.execute({ name: "资料", computer: null }, execution("d"))).not.toHaveProperty("computer");
    await manager.memory.write({ name: "资料" }, "先看官方文档。");
    expect(await configure.execute({ name: "资料", remove: true }, execution("e"))).toEqual({ name: "资料", removed: true });
    expect(await manager.agents.list()).toEqual([]);
    await expect(readFile(join(path, "agents", `${encodeURIComponent("资料")}.md`), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await manager.stop();
  }
});

it("resumes an idle 子 bot's session with only the new work, and keeps its lessons", async () => {
  const { path, manager, requests, create, configure, settled } = await harness([
    { status: "succeeded", result: "已激活", artifacts: ["workspace:///before.png"], memory: "激活入口在设置页；重置后额度栏显示 0。" },
    { status: "succeeded", result: "重置后又激活了", artifacts: ["workspace:///after.png"] },
  ]);
  try {
    await configure.execute({ name: "agy 管家", duty: "照看 agy 账号的激活和额度", tools: ["computer_exec"], computer: COMPUTER }, execution("0"));
    const first = (await create.execute({ agent: "agy 管家", kind: "computer", instruction: "激活 agy", timeLimitMinutes: 10 }, execution("a"))) as {
      id: string;
    };
    await settled(first.id);
    expect(requests[0]!.system).not.toContain("之前的任务记下的经验");
    expect(await readFile(join(path, "agents", `${encodeURIComponent("agy 管家")}.md`), "utf8")).toBe("激活入口在设置页；重置后额度栏显示 0。\n");

    const second = (await create.execute(
      { agent: "agy 管家", kind: "computer", instruction: "它被重置了，再激活一次", timeLimitMinutes: 15 },
      execution("b"),
    )) as {
      id: string;
    };
    expect(second.id).toBe(first.id);
    await settled(first.id);
    expect(requests[1]!.system).toContain("你之前的任务记下的经验（照着用，和实际不符时以实际为准）：\n激活入口在设置页；重置后额度栏显示 0。");
    // The earlier run is in the transcript; the resumed run adds the new work, not the first delegation again.
    expect(requests[1]!.messages).toContain("已激活");
    expect(requests[1]!.messages.match(/激活 agy/g)).toHaveLength(1);
    expect(requests[1]!.messages).toContain("主对话的新要求：它被重置了，再激活一次");
    const record = (await manager.store.get(first.id))!;
    expect(record).toMatchObject({ result: "重置后又激活了", timeLimitMinutes: 15, artifacts: ["workspace:///before.png", "workspace:///after.png"] });
    expect(record.followUp).toBeUndefined();
    expect(await manager.memory.read({ name: "agy 管家" })).toBe("激活入口在设置页；重置后额度栏显示 0。");
  } finally {
    await manager.stop();
  }
});

it("opens another session for a 子 bot that is busy or does another kind of work now", async () => {
  const { manager, create } = await harness([]);
  // The first session never finishes while the second delegation comes in.
  await manager.store.create({ ...origin, key: "busy", kind: "computer", agent: "运维", instruction: "装 komari" });
  try {
    const busy = (await manager.store.list(origin.channel))[0]!;
    await manager.store.update(busy.id, (row) => {
      row.status = "running";
    });
    await manager.agents.save("运维", { duty: "服务器上的运维", tools: ["computer_exec", "bash"], computer: COMPUTER });
    await manager.agents.session("运维", origin.channel, busy.id);
    const other = (await create.execute({ agent: "运维", kind: "computer", instruction: "看磁盘", timeLimitMinutes: 10 }, execution("a"))) as { id: string };
    expect(other.id).not.toBe(busy.id);
    expect((await manager.agents.get("运维"))?.sessions[origin.channel]).toBe(other.id);
    await manager.store.update(other.id, (row) => {
      row.status = "succeeded";
    });
    const content = (await create.execute({ agent: "运维", kind: "content", instruction: "写周报", timeLimitMinutes: 10 }, execution("b"))) as { id: string };
    expect(content.id).not.toBe(other.id);
  } finally {
    await manager.stop();
  }
});

it("opens a new session for a bot whose session belongs to an archived conversation", async () => {
  const { manager, create, configure, settled } = await harness([
    { status: "succeeded", result: "第一次" },
    { status: "succeeded", result: "第二次" },
  ]);
  try {
    await configure.execute({ name: "资料", duty: "整理资料", tools: ["bash"] }, execution("0"));
    const work = { agent: "资料", kind: "content", instruction: "整理", timeLimitMinutes: 10 };
    const first = (await create.execute(work, execution("a"))) as { id: string };
    await settled(first.id);
    const after = { ...origin, session: "next.jsonl" };
    const next = (manager.plugin(after).tools as AgentTool[]).find((tool) => tool.name === "task_create")!;
    const second = (await next.execute(work, execution("b"))) as { id: string };
    expect(second.id).not.toBe(first.id);
    expect(await manager.store.get(second.id)).toMatchObject({ session: "next.jsonl" });
    await settled(second.id);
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
  await memory.write({ name: "资料" }, "旧经验", "");
  await memory.write({ name: "资料" }, "任务一的经验", "旧经验");
  await memory.write({ name: "资料" }, "任务二的经验", "旧经验");
  expect(await memory.read({ name: "资料" })).toBe("任务一的经验\n\n任务二的经验");
});

it("answers the account holder's word in the group it was said in, and wakes no conversation with it", async () => {
  const { manager, requests, configure, create, notify, settled } = await harness([
    { status: "succeeded", result: "磁盘还剩一半" },
    { status: "succeeded", result: "日志清掉了" },
    { status: "succeeded", result: "另一个群的结果" },
    { status: "succeeded", result: "给主 bot 的结果" },
    { status: "succeeded", result: "接手后的结果" },
  ]);
  const said = async (group: string) => (await manager.groupLog.read(group, 10)).map((message) => [message.agent, message.from, message.text]);
  try {
    await configure.execute({ name: "运维", duty: "服务器上的运维", tools: ["computer_exec"], computer: COMPUTER }, execution("0"));
    const first = await manager.assign("运维", "查一下磁盘", origin, "group:1", "g1");
    expect(first).toMatchObject({ agent: "运维", kind: "computer", group: "g1" });
    await settled(first.id);
    // More for the same bot in the group carries on in its session there.
    const second = await manager.assign("运维", "把旧日志清掉", origin, "group:2", "g1");
    expect(second.id).toBe(first.id);
    await vi.waitFor(async () => expect((await manager.store.get(first.id))?.result).toBe("日志清掉了"));
    expect(requests[1]!.messages).toContain("主人的新要求：把旧日志清掉");
    expect((await manager.store.get(first.id))?.notification).toBe("skipped");
    const whole = [
      ["运维", "owner", "查一下磁盘"],
      ["运维", "agent", "磁盘还剩一半"],
      ["运维", "owner", "把旧日志清掉"],
      ["运维", "agent", "日志清掉了"],
    ];
    await vi.waitFor(async () => expect(await said("g1")).toEqual(whole));
    expect(await manager.groupLog.read("g1", 1)).toMatchObject([{ text: "日志清掉了", status: "succeeded", taskId: first.id }]);

    // Another group is another session, and shows only what was said in it.
    const other = await manager.assign("运维", "看看内存", origin, "group:3", "g2");
    expect(other.id).not.toBe(first.id);
    await settled(other.id);
    await vi.waitFor(async () =>
      expect(await said("g2")).toEqual([
        ["运维", "owner", "看看内存"],
        ["运维", "agent", "另一个群的结果"],
      ]),
    );
    expect(notify).not.toHaveBeenCalled();

    // What the main bot hands the bot is between the two: its own session, its result to the main bot, in no group.
    const main = (await create.execute({ agent: "运维", kind: "computer", instruction: "装个软件", timeLimitMinutes: 10 }, execution("m"))) as { id: string };
    expect([first.id, other.id]).not.toContain(main.id);
    await settled(main.id);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    // A group's task the main bot carries on is the main bot's from then on.
    await manager.update(first.id, "顺便看看负载", origin.channel);
    await vi.waitFor(async () => expect((await manager.store.get(first.id))?.result).toBe("接手后的结果"));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    expect(await manager.store.get(first.id)).not.toHaveProperty("group");
    expect(await said("g1")).toEqual(whole);
    await expect(manager.assign("没有的", "x", origin, "group:4", "g1")).rejects.toMatchObject({ code: "task_agent_unknown" });
  } finally {
    await manager.stop();
  }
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
    saved: async () => {},
    folder: (id) => join(path, "characters", id),
  };
}

// User, 2026-12-02: a 普通 bot has the main bot's files and can become it; the main bot makes them and hands them work too.
it("lets the main bot make a 普通 bot and hand it work, with its SOUL, AGENTS and MEMORY and every tool of the task", async () => {
  const { path, manager, requests, conventions, create, configure, status, settled } = await harness([
    { status: "succeeded", result: "写好了", memory: "周报模板在共享盘。" },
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
    expect(conventions.get("id-小编")).toBe("先列提纲");
    // A 子 bot cannot take its name, and the main bot hands itself nothing.
    expect(await manager.saveAgent("小编", { duty: "x", tools: ["bash"] }).catch((error: { code: string }) => error.code)).toBe("task_agent_name_taken");
    expect(await create.execute({ agent: "凛", kind: "content", instruction: "写周报", timeLimitMinutes: 10 }, execution("e"))).toMatchObject({
      error: { code: "task_character_main" },
    });
    expect(await status.execute({}, execution("s"))).toMatchObject({ agents: [{ name: "小编", type: "bot", duty: "负责写周报的编辑" }] });
    const task = (await create.execute({ agent: "小编", kind: "computer", instruction: "写周报", timeLimitMinutes: 10 }, execution("f"))) as { id: string };
    await settled(task.id);
    expect(requests[0]!.system).toContain("你是「小编」，这次在后台做事");
    expect(requests[0]!.system).toContain("负责写周报的编辑\n你做事的约定（AGENTS.md）：\n先列提纲");
    expect(requests[0]!.tools).toContain("computer_exec");
    await vi.waitFor(async () => expect(await readFile(join(path, "characters", "id-小编", "MEMORY.md"), "utf8")).toBe("周报模板在共享盘。\n"));
    // Its latest task here is its session.
    const again = (await create.execute({ agent: "小编", kind: "computer", instruction: "再写一份", timeLimitMinutes: 10 }, execution("g"))) as { id: string };
    expect(again.id).toBe(task.id);
    await settled(task.id);
    expect(requests[1]!.system).toContain("周报模板在共享盘。");
    expect(await configure.execute({ name: "小编", persona: "# 身份\n主编" }, execution("h"))).toEqual({ name: "小编", type: "bot" });
    expect(bots.find((bot) => bot.name === "小编")!.soul).toBe("# 身份\n主编");
    expect(await configure.execute({ name: "小编", remove: true }, execution("i"))).toMatchObject({ error: { code: "task_character_remove" } });
    release();
    expect(await manager.bots(origin.channel)).toEqual([]);
  } finally {
    await manager.stop();
  }
});
