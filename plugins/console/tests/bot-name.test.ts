import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createRoleCard } from "@yesimbot/character-cards";
import { blankRoleCardText } from "@yesimbot/contracts/role-cards";
import { afterEach, describe, expect, it } from "vitest";

import { botName, DEFAULT_BOT_NAME } from "../src/characters/bot-name.js";
import type { Host } from "../src/host.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function host(plugins: Record<string, unknown>): Promise<Host> {
  const baseDir = await mkdtemp(join(tmpdir(), "yesimbot-bot-name-"));
  dirs.push(baseDir);
  await createRoleCard(baseDir, "anon", { ...blankRoleCardText("千早爱音"), pictures: {} });
  return { baseDir, loader: { config: { plugins } } } as unknown as Host;
}

describe("botName", () => {
  it("is the main bot's role card name, also inside a group", async () => {
    expect(await botName(await host({ yesimbot: { characterCard: "anon" } }))).toBe("千早爱音");
    expect(await botName(await host({ "group:main": { $collapsed: false, "yesimbot:x1": { characterCard: "anon" } } }))).toBe("千早爱音");
  });

  it("is the plain name when Core is off, has no card, or the card cannot be read", async () => {
    expect(await botName(await host({ "~yesimbot": { characterCard: "anon" } }))).toBe(DEFAULT_BOT_NAME);
    expect(await botName(await host({ "~group:main": { yesimbot: { characterCard: "anon" } } }))).toBe(DEFAULT_BOT_NAME);
    expect(await botName(await host({ yesimbot: {} }))).toBe(DEFAULT_BOT_NAME);
    expect(await botName(await host({ yesimbot: { characterCard: "missing" } }))).toBe(DEFAULT_BOT_NAME);
  });
});
