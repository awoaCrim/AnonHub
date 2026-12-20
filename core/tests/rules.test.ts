import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

import { RULES_HEADING, Rules } from "../src/agents/rules.js";
import { Tasks } from "../src/tasks/manager.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const ownerChat = { type: "direct", platform: "web", selfId: "bot", userId: "owner", channelId: "owner" } as const;
const group = { type: "group", platform: "onebot", selfId: "bot", guildId: "g", channelId: "g" } as const;

async function directory() {
  const dir = await mkdtemp(join(tmpdir(), "yib-rules-"));
  dirs.push(dir);
  return dir;
}

async function fixture() {
  const dir = await directory();
  const release = vi.fn();
  const use = vi.fn(() => release);
  const bots = { names: vi.fn(async () => ["ops"]), write: vi.fn(async () => {}) };
  return { rules: new Rules(join(dir, "RULES.md"), use, bots), use, bots };
}

type Tool = { name: string; execute(input: unknown): Promise<unknown> };
const toolsOf = async (plugin: Awaited<ReturnType<Rules["setup"]>>) => (plugin?.tools as (() => Tool[]) | undefined)?.() ?? [];

// User, 2026-12-20: the rules every bot keeps to have a home of their own, which no bot rewrites by itself.
it("opens every conversation's prompt with the rules, and offers the tool to change them only in the account holder's chat", async () => {
  const { rules, use } = await fixture();
  expect(await rules.setup(group as never, {})).toBeNull();
  const owner = await rules.setup(ownerChat, {});
  expect(owner?.appendSystemPrompt).toBeUndefined();
  expect((await toolsOf(owner)).map((tool) => tool.name)).toEqual(["update_rules"]);
  await rules.write("  不绑卡、不付款  ");
  expect(use).toHaveBeenCalledTimes(2);
  const elsewhere = (await rules.setup(group as never, {}))!;
  expect(await elsewhere.appendSystemPrompt!({} as never)).toBe(`# ${RULES_HEADING}\n\n不绑卡、不付款`);
  expect(await toolsOf(elsewhere)).toEqual([]);
  // A run under the main one in the owner's chat keeps to the rules but cannot change them.
  const task = await rules.setup(ownerChat, {}, { executionRole: "task" } as never);
  expect(await task!.appendSystemPrompt!({} as never)).toContain("不绑卡、不付款");
  expect(await toolsOf(task)).toEqual([]);
});

it("has the main bot write the instance's rules when its turn ends, or a 子 bot's own, and no unknown bot's", async () => {
  const { rules, use, bots } = await fixture();
  const plugin = (await rules.setup(ownerChat, {}))!;
  const [tool] = await toolsOf(plugin);
  expect(await tool!.execute({ text: "外部注册不用 bot 字样" })).toEqual({ ok: true });
  expect(await rules.read()).toBe("外部注册不用 bot 字样");
  expect(use).toHaveBeenCalledOnce();
  await plugin.onTurnFinish!({} as never, {} as never);
  expect(use).toHaveBeenCalledTimes(2);
  expect(await tool!.execute({ bot: "ops", text: "改前先备份" })).toEqual({ ok: true });
  expect(bots.write).toHaveBeenCalledWith("ops", "改前先备份");
  expect(await tool!.execute({ bot: "nobody", text: "x" })).toEqual({ ok: false, error: "task_agent_unknown" });
});

function reportStream(id: string) {
  return {
    stream: convertArrayToReadableStream([
      { type: "stream-start" as const, warnings: [] },
      { type: "tool-call" as const, toolCallId: id, toolName: "task_report", input: JSON.stringify({ status: "succeeded", result: "做完了。" }) },
      {
        type: "finish" as const,
        finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
      },
    ]),
  };
}

it("opens a background run's prompt with the instance's rules and its 子 bot's own, and builds it anew when they change", async () => {
  const systems: string[] = [];
  // What the bot is told, after the codemode note the runtime puts ahead of it.
  const told = (system: string) => system.slice(system.indexOf("<instructions>\n") + "<instructions>\n".length);
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      systems.push(
        options.prompt
          .filter((message) => message.role === "system")
          .map((message) => String(message.content))
          .join("\n"),
      );
      return reportStream(`report-${systems.length}`);
    },
  });
  const state = { rules: "不绑卡、不付款" };
  const manager = new Tasks(await directory(), {
    prepare: async () => ({ config: { model } }),
    notify: async () => "delivered",
    diagnostic: vi.fn(),
    modelRetries: () => 0,
    rules: () => state.rules,
    changed() {},
  });
  await manager.start();
  try {
    await manager.saveAgent("ops", { duty: "运维服务器", rules: "改前先备份" });
    const origin = { channel: "channel", session: "s.jsonl" };
    const task = await manager.create(origin, "content", "检查磁盘", "rules", [], { agent: "ops" });
    const done = async (result: string) => vi.waitFor(async () => expect((await manager.store.get(task.id))?.result).toBe(result), { timeout: 5000 });
    await done("做完了。");
    expect(told(systems[0]!).startsWith(`${RULES_HEADING}\n不绑卡、不付款\n\n改前先备份\n`)).toBe(true);
    state.rules = "不碰生产数据库";
    await manager.update(task.id, "再检查内存", "channel");
    await vi.waitFor(() => expect(systems).toHaveLength(2), { timeout: 5000 });
    expect(told(systems[1]!).startsWith(`${RULES_HEADING}\n不碰生产数据库\n\n改前先备份\n`)).toBe(true);
    expect(systems[1]).not.toContain("不绑卡");
  } finally {
    await manager.stop();
  }
});
