import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

import { Tasks } from "../src/tasks/manager.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const COMPUTER = "0b0d6c4e-6a53-4d6e-9f3b-2f3a8f0f8a11";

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
