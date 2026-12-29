import { expect, it } from "vitest";

import { BOT_COLORS, BOT_SHAPES, isBotLook, nextBotLook, splitBotLook, type BotLook } from "../src/bot-looks.js";

it("gives each new bot a look of its own, with every color and shape worn once before any is worn twice", () => {
  const worn: BotLook[] = [];
  for (let index = 0; index < BOT_COLORS.length * BOT_SHAPES.length; index++) worn.push(nextBotLook(worn));
  expect(new Set(worn).size).toBe(worn.length);
  const first = worn.slice(0, 8).map(splitBotLook);
  expect(new Set(first.map((look) => look.color)).size).toBe(8);
  expect(new Set(first.map((look) => look.shape)).size).toBe(8);
  expect(isBotLook(nextBotLook(worn))).toBe(true);
});

it("takes the place of a bot that is gone", () => {
  expect(nextBotLook(["cat-orange", "bunny-green"])).toBe("ghost-blue");
  expect(["ghost-blue", "ghost", "blue-ghost", "ghost-blue-x", null].map(isBotLook)).toEqual([true, false, false, false, false]);
});
