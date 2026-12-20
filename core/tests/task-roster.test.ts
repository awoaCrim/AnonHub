import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentTool } from "@yesimbot/agent-runtime";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

import { staleTools } from "../src/tasks/agents.js";
import { Tasks } from "../src/tasks/manager.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const COMPUTER = "0b0d6c4e-6a53-4d6e-9f3b-2f3a8f0f8a11";

/** The system prompt and the input of each model request. */
function recording() {
  const requests: { system: string; input: string }[] = [];
  const text = (messages: { role: string; content: unknown }[], role: string) =>
    messages
      .filter((message) => message.role === role)
      .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
      .join("\n");
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      requests.push({ system: text(options.prompt, "system"), input: text(options.prompt, "user") });
      return reportStream(`report-${requests.length}`);
    },
  });
  return { requests, model };
}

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

// User, 2026-12-20: each 子 bot knows who does what from the bots themselves, not from lessons copied by hand.
it("shows a 子 bot the other bots, their computers and the tools only they have", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yib-roster-"));
  dirs.push(dir);
  const systems: string[] = [];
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
  const manager = new Tasks(dir, {
    prepare: async () => ({ config: { model } }),
    notify: async () => "delivered",
    diagnostic: vi.fn(),
    modelRetries: () => 0,
    computers: async () => [{ id: COMPUTER, name: "办公室的电脑" }],
    changed() {},
  });
  await manager.start();
  try {
    await manager.saveAgent("运维", {
      duty: "服务器上的运维",
      tools: ["task_history", "computer_exec", "computer_job", "telegram-send_message", "telegram-get_messages"],
      computer: COMPUTER,
    });
    await manager.saveAgent("查价", { duty: "游戏物品查价".repeat(20), tools: ["task_history", "poe2_trade_link"] });
    await manager.saveAgent("调研", { duty: "资料调研", tools: ["task_history"] });
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "查一下资料", "roster", [], { agent: "调研" });
    await vi.waitFor(async () => expect((await manager.store.get(task.id))?.result).toBe("做完了。"), { timeout: 5000 });
    const system = systems[0]!;
    expect(system).toContain("其他 bot（不归你负责的事不要做：用 task_report 报 failed，写明该交给谁");
    expect(system).toContain("- 运维：服务器上的运维（电脑「办公室的电脑」；有你没有的工具：computer_*、telegram-*）");
    // A long duty is cut to what the main bot's overview shows.
    expect(system).toContain(`- 查价：${"游戏物品查价".repeat(10)}…（有你没有的工具：poe2_trade_link）`);
    expect(system).not.toContain("- 调研：");
  } finally {
    await manager.stop();
  }
});

// User, 2026-12-20: a run without tools its bot was given says which, instead of the bot finding out halfway.
it("tells a 子 bot which of its tools this run does not have", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yib-roster-"));
  dirs.push(dir);
  const { requests, model } = recording();
  const manager = new Tasks(dir, {
    prepare: async () => ({ config: { model } }),
    notify: async () => "delivered",
    diagnostic: vi.fn(),
    modelRetries: () => 0,
    changed() {},
  });
  await manager.start();
  try {
    await manager.saveAgent("外联", { duty: "外联", tools: ["task_history", "task_*", "telegram-send_message", "poe2brain-*"] });
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "发个消息", "lacking", [], { agent: "外联" });
    await vi.waitFor(async () => expect((await manager.store.get(task.id))?.result).toBe("做完了。"), { timeout: 5000 });
    // A group counts as there when any of its tools is.
    expect(requests[0]!.input).toContain("这次运行没有你配置的这些工具：telegram-send_message、poe2brain-*（");
    expect(requests[0]!.input).not.toContain("task_history（");
  } finally {
    await manager.stop();
  }
});

// User, 2026-12-20: an MCP server renamed its tools and a bot kept the old names, unnoticed.
it("finds the tool choices that name no tool there is, but not those of a server that is offline", () => {
  const catalog = {
    names: ["web_search", "gmail_send"],
    groups: [
      { name: "fxtwitter", tools: ["fxtwitter-read_x"] },
      { name: "telegram", tools: [], offline: true as const },
    ],
  };
  expect(staleTools(["web_search", "gmail_*", "fxtwitter-*", "fxtwitter-get_tweet", "telegram-send_message", "opencli-*"], catalog)).toEqual([
    "fxtwitter-get_tweet",
    "opencli-*",
  ]);
});

it("tells the main bot which of a 子 bot's tools are gone, when it saves the bot and in task_status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yib-roster-"));
  dirs.push(dir);
  const manager = new Tasks(dir, {
    prepare: vi.fn(),
    notify: async () => "delivered",
    diagnostic: vi.fn(),
    toolCatalog: () => ({ names: ["web_search"], groups: [{ name: "fxtwitter", tools: ["fxtwitter-read_x"] }] }),
    changed() {},
  });
  await manager.start();
  try {
    const tools = manager.plugin({ channel: "channel", session: "s.jsonl" }).tools as AgentTool[];
    const call = (name: string, input: unknown) => tools.find((tool) => tool.name === name)!.execute(input as never, {} as never);
    expect(await call("task_agent", { name: "外联", duty: "外联", tools: ["web_search", "fxtwitter-get_tweet"] })).toMatchObject({
      unknownTools: ["fxtwitter-get_tweet"],
    });
    const overview = (await call("task_status", {})) as { agents: { name: string; unknownTools?: string[] }[] };
    expect(overview.agents.find((agent) => agent.name === "外联")?.unknownTools).toEqual(["fxtwitter-get_tweet"]);
    expect(await call("task_agent", { name: "外联", tools: ["web_search", "fxtwitter-*"] })).not.toHaveProperty("unknownTools");
  } finally {
    await manager.stop();
  }
});
