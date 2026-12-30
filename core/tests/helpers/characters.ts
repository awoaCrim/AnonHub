import { join } from "node:path";

import type { CharacterBot, CharacterBots } from "../../src/tasks/agents.js";

/** The characters as roleplay keeps them, in memory. */
export function characters(path: string, main: string, bots: CharacterBot[]): CharacterBots {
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
