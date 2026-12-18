import { isRoleCardId, readRoleCard } from "@yesimbot/character-cards";

import type { Host } from "../host.js";
import { pluginBaseName } from "../shared/plugin-catalog.js";

/** What the bot is called when roleplay is off or its card cannot be read; the web shell says the same. */
export const DEFAULT_BOT_NAME = "我的 bot";

/**
 * The bot's name for the chat: the active role card's while the roleplay extension is enabled, otherwise
 * {@link DEFAULT_BOT_NAME}. Read from the saved configuration on each call, so switching the card shows at once.
 */
export async function botName(ctx: Host): Promise<string> {
  const id = activeCard(ctx.loader.config.plugins ?? {});
  if (!id) return DEFAULT_BOT_NAME;
  try {
    return (await readRoleCard(ctx.baseDir, id)).card.name.trim() || DEFAULT_BOT_NAME;
  } catch {
    return DEFAULT_BOT_NAME;
  }
}

/** The enabled roleplay entry's card, also inside an enabled group; a disabled entry or group starts with `~`. */
function activeCard(plugins: Record<string, unknown>): string | undefined {
  for (const [key, value] of Object.entries(plugins)) {
    if (key.startsWith("~") || !value || typeof value !== "object") continue;
    if (key.startsWith("group:")) {
      const found = activeCard(value as Record<string, unknown>);
      if (found) return found;
      continue;
    }
    const card = (value as Record<string, unknown>).characterCard;
    if (pluginBaseName(key) === "yesimbot-roleplay" && isRoleCardId(card)) return card;
  }
  return undefined;
}
