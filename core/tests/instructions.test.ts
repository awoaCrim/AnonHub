import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { Instructions } from "../src/agents/instructions.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const scope = { type: "direct", platform: "web", selfId: "bot", userId: "owner", channelId: "owner" } as const;

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "yib-instructions-"));
  dirs.push(dir);
  const release = vi.fn();
  const use = vi.fn(() => release);
  const state = { main: undefined as string | undefined, lessons: "" };
  const path = (character = state.main) => join(dir, "data", character ?? "", "AGENTS.md");
  return { instructions: new Instructions({ path, lessons: async () => state.lessons }, use), state, use, release };
}

it("puts the main bot's AGENTS.md into its prompt, and gives a background task neither it nor the tool", async () => {
  const { instructions, use, release } = await fixture();
  expect((await instructions.setup(scope, {}))?.appendSystemPrompt).toBeUndefined();
  await instructions.write("  运维的事交给运维 Bot  ");
  // Registered again: every conversation builds its prompt anew.
  expect(release).toHaveBeenCalledOnce();
  expect(use).toHaveBeenCalledTimes(2);
  const plugin = (await instructions.setup(scope, {}))!;
  expect(await plugin.appendSystemPrompt!({} as never)).toBe("# 做事约定（AGENTS.md）\n\n运维的事交给运维 Bot");
  expect(await instructions.setup(scope, {}, { executionRole: "content" } as never)).toBeNull();
});

it("applies the bot's own rewrite when its turn ends, so the turn's replies still go out", async () => {
  const { instructions, use } = await fixture();
  const changed = vi.fn();
  instructions.subscribe(changed);
  const plugin = (await instructions.setup(scope, {}))!;
  const [tool] = (plugin.tools as () => { execute(input: unknown): Promise<unknown> }[])();
  expect(await tool!.execute({ text: "先查再改" })).toEqual({ ok: true });
  expect(await instructions.read()).toBe("先查再改");
  expect(changed).toHaveBeenCalledOnce();
  expect(use).toHaveBeenCalledOnce();
  await plugin.onTurnFinish!({} as never, {} as never);
  await plugin.onTurnFinish!({} as never, {} as never);
  expect(use).toHaveBeenCalledTimes(2);
});

// User, 2026-12-02: every 普通 bot has the same files, and any of them can be made the main bot.
it("keeps one AGENTS.md per 普通 bot, and gives conversations the main one's with what it learned", async () => {
  const { instructions, state, use } = await fixture();
  state.main = "rin";
  await instructions.write("先查再改", "rin");
  expect(use).toHaveBeenCalledTimes(2);
  // Another bot's file is in no conversation's prompt.
  await instructions.write("话少", "aoi");
  expect(use).toHaveBeenCalledTimes(2);
  state.lessons = "面板在 8080。";
  const prompt = async () => (await instructions.setup(scope, {}))!.appendSystemPrompt!({} as never);
  expect(await prompt()).toBe("# 做事约定（AGENTS.md）\n\n先查再改\n\n# 你在后台做事时积累的经验（MEMORY.md）\n\n面板在 8080。");
  state.main = "aoi";
  state.lessons = "";
  expect(await prompt()).toBe("# 做事约定（AGENTS.md）\n\n话少");
  expect(await instructions.read("rin")).toBe("先查再改");
});
