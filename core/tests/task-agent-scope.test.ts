import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AgentTool } from "@yesimbot/agent-runtime";
import { convertArrayToReadableStream } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

import type { ChannelContext } from "../src/channels/index.js";
import type { CharacterBot } from "../src/tasks/agents.js";
import { Tasks } from "../src/tasks/manager.js";
import { characters } from "./helpers/characters.js";
import { MockLanguageModelV3 } from "./helpers/code-mode.js";
import { waitForTask } from "./helpers/wait.js";

// User, 2026-12-21: a conversation's bot sees and hands work only to the 子 bots made there; the account holder's own
// chat sees every one of them.
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const owner: ChannelContext = { type: "direct", platform: "web", selfId: "bot", channelId: "owner", userId: "owner" };
const group: ChannelContext = { type: "guild", platform: "onebot", selfId: "qqbot", channelId: "room", guildId: "room" };
const other: ChannelContext = { ...group, channelId: "hall", guildId: "hall" };
const origins = {
  owner: { scope: owner, channel: "direct-web-owner", session: "a.jsonl" },
  group: { scope: group, channel: "guild-room", session: "b.jsonl" },
  other: { scope: other, channel: "guild-hall", session: "c.jsonl" },
};
const execution = (id: string) => ({ turnId: `turn-${id}`, toolCallId: id, messages: [] }) as never;

async function harness() {
  const path = await mkdtemp(join(tmpdir(), "yib-task-agent-scope-"));
  dirs.push(path);
  const model = new MockLanguageModelV3({
    doStream: ({ abortSignal }) => new Promise((_, reject) => abortSignal?.addEventListener("abort", () => reject(abortSignal.reason))),
  });
  const manager = new Tasks(path, {
    prepare: async () => ({ config: { model, tools: [] } }),
    holderChat: (channel) => channel === origins.owner.channel,
    notify: vi.fn(async () => "delivered" as const),
    diagnostic: vi.fn(),
    changed: vi.fn(),
  });
  await manager.start();
  const tool = (where: keyof typeof origins, name: string) => (manager.plugin(origins[where]).tools as AgentTool[]).find((item) => item.name === name)!;
  const call = (where: keyof typeof origins, name: string, input: Record<string, unknown>) => tool(where, name).execute(input as never, execution(name));
  const names = async (where: keyof typeof origins) =>
    ((await call(where, "task_status", {})) as { agents?: { name: string }[] }).agents?.map((bot) => bot.name).sort() ?? [];
  return { path, manager, call, names };
}

it("gives a 子 bot to the conversation that made it, and lets the account holder's chat see every one", async () => {
  const { manager, call, names } = await harness();
  await call("owner", "task_agent", { name: "ops", duty: "运维" });
  await call("group", "task_agent", { name: "poe2", duty: "PoE2 造车" });
  expect(await manager.agents.get("ops")).not.toHaveProperty("conversation");
  expect(await manager.agents.get("poe2")).toMatchObject({ conversation: "guild-room" });

  expect(await names("owner")).toEqual(["ops", "poe2"]);
  expect(await names("group")).toEqual(["poe2"]);
  expect(await names("other")).toEqual([]);

  const task = { title: "试试", instruction: "做点事", timeLimitMinutes: 5, sessionTitle: "一件事" };
  await expect(call("group", "task_create", { ...task, agent: "ops" })).resolves.toMatchObject({ ok: false, error: { code: "task_agent_unknown" } });
  await expect(call("other", "task_create", { ...task, agent: "poe2" })).resolves.toMatchObject({ ok: false, error: { code: "task_agent_unknown" } });
  await expect(call("other", "task_agent", { name: "poe2", duty: "别的" })).resolves.toMatchObject({ ok: false, error: { code: "task_agent_name_taken" } });
  await expect(call("other", "task_agent", { name: "poe2", remove: true })).resolves.toMatchObject({ ok: false, error: { code: "task_agent_name_taken" } });
  expect(await manager.agents.get("poe2")).toMatchObject({ duty: "PoE2 造车", conversation: "guild-room" });

  // The account holder changes any of them; the conversation it belongs to stays.
  await call("owner", "task_agent", { name: "poe2", duty: "PoE2 造车与交易" });
  expect(await manager.agents.get("poe2")).toMatchObject({ duty: "PoE2 造车与交易", conversation: "guild-room" });
  await manager.stop();
});

it("lets every conversation hand work to a shared 子 bot, each in sessions of its own, and only the account holder change it", async () => {
  const { manager, call, names } = await harness();
  await call("owner", "task_agent", { name: "general", duty: "通用调研", shared: true });
  expect(await manager.agents.get("general")).toMatchObject({ shared: true });
  expect(await names("group")).toEqual(["general"]);

  const task = { title: "查一下", instruction: "查点东西", timeLimitMinutes: 5, agent: "general" };
  await call("owner", "task_create", { ...task, sessionTitle: "主人的事" });
  await call("group", "task_create", { ...task, sessionTitle: "群里的事" });
  const sessions = async (where: "owner" | "group" | "other") =>
    ((await call(where, "task_status", {})) as { agents: { sessions?: { id: string; title: string }[] }[] }).agents[0]!.sessions ?? [];
  expect((await sessions("owner")).map((item) => item.title).sort()).toEqual(["主人的事", "群里的事"].sort());
  expect((await sessions("group")).map((item) => item.title)).toEqual(["群里的事"]);
  expect(await sessions("other")).toEqual([]);
  const owners = (await sessions("owner")).find((item) => item.title === "主人的事")!.id;
  const unknown = { ok: false, error: { code: "task_session_unknown" } };
  await expect(call("group", "task_create", { ...task, session: owners })).resolves.toMatchObject(unknown);
  await expect(call("group", "task_session", { id: owners, title: "改名" })).resolves.toMatchObject(unknown);
  await expect(call("group", "task_status", { id: owners })).resolves.not.toHaveProperty("rounds");

  const refused = { ok: false, error: { code: "task_agent_not_yours" } };
  await expect(call("group", "task_agent", { name: "general", duty: "别的" })).resolves.toMatchObject(refused);
  await expect(call("group", "task_agent", { name: "general", remove: true })).resolves.toMatchObject(refused);
  await expect(call("group", "task_agent", { name: "mine", duty: "群里的", shared: true })).resolves.toMatchObject(refused);
  await call("owner", "task_agent", { name: "general", shared: false });
  expect(await names("group")).toEqual([]);
  await manager.stop();
});

it("lets every conversation hand work to a 普通 bot, and only the account holder's chat make, change or remove one", async () => {
  const { path, manager, call, names } = await harness();
  const bots: CharacterBot[] = [{ id: "rin", name: "凛", about: "", soul: "# 身份\n凛" }];
  manager.useCharacters(characters(path, "rin", bots));
  await call("owner", "task_agent", { name: "小编", type: "bot", persona: "# 身份\n编辑" });
  expect(await names("group")).toEqual(["小编"]);
  const refused = { ok: false, error: { code: "task_agent_not_yours" } };
  await expect(call("group", "task_agent", { name: "小编", persona: "# 身份\n别人" })).resolves.toMatchObject(refused);
  await expect(call("group", "task_agent", { name: "小编", remove: true })).resolves.toMatchObject(refused);
  await expect(call("group", "task_agent", { name: "新的", type: "bot", persona: "# 身份\n新的" })).resolves.toMatchObject(refused);
  expect(bots.map((bot) => [bot.name, bot.soul])).toEqual([
    ["凛", "# 身份\n凛"],
    ["小编", "# 身份\n编辑"],
  ]);
  await manager.stop();
});

// A friend's private chat once searched the work of every conversation: being a direct chat was taken for being the owner's.
it("shows a bot's earlier work of every conversation only to a task of the account holder's own chat", async () => {
  const path = await mkdtemp(join(tmpdir(), "yib-task-agent-scope-"));
  dirs.push(path);
  const seen: string[] = [];
  let step = 0;
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      const [toolName, input] = step++ % 2 ? ["task_report", { status: "succeeded", result: "好了" }] : ["task_history", {}];
      if (toolName === "task_report") seen.push(JSON.stringify(options.prompt.filter((message) => message.role === "tool")));
      return {
        stream: convertArrayToReadableStream([
          { type: "stream-start" as const, warnings: [] },
          { type: "tool-call" as const, toolCallId: `call-${step}`, toolName: toolName as string, input: JSON.stringify(input) },
          {
            type: "finish" as const,
            finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
          },
        ]),
      } as never;
    },
  });
  const friend = "direct-onebot-friend";
  const manager = new Tasks(path, {
    prepare: async () => ({ config: { model, tools: [] } }),
    holderChat: (channel) => channel === origins.owner.channel,
    notify: vi.fn(async () => "delivered" as const),
    diagnostic: vi.fn(),
    changed: vi.fn(),
  });
  await manager.start();
  try {
    await manager.saveAgent("资料", { duty: "整理资料", shared: true });
    const { record } = await manager.store.create({
      key: "old",
      channel: origins.group.channel,
      session: "b.jsonl",
      kind: "content",
      instruction: "群里的旧事",
    });
    await manager.store.update(record.id, (row) => void (row.status = "succeeded"));
    for (const [index, channel] of [friend, origins.owner.channel].entries()) {
      const task = await manager.create({ channel, session: "s.jsonl" }, "task", "查以前的工作", `task-${index}`, [], { agent: "资料" });
      await waitForTask(async () => expect((await manager.store.get(task.id))?.status).toBe("succeeded"));
    }
    expect(seen[0]).not.toContain("群里的旧事");
    expect(seen[1]).toContain("群里的旧事");
  } finally {
    await manager.stop();
  }
});
