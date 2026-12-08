import { platformLabel } from "@yesimbot/contracts/platforms";
import { reactive } from "vue";

/**
 * Words for the bot's own chat: on a website it is the 网页对话 beside QQ and WeChat; in the desktop app's own console
 * it is just 对话 (user, 2026-12-08). Set from the session's features.
 */
export const terms = reactive({ chat: "网页对话", sessions: "网页会话", group: "网页" });

export function useLocalTerms(local: boolean): void {
  Object.assign(terms, local ? { chat: "对话", sessions: "会话", group: "对话" } : { chat: "网页对话", sessions: "网页会话", group: "网页" });
}

/** A platform's name, with the bot's own chat named as above. */
export function platformName(id: string): string {
  return id === "web" ? terms.group : platformLabel(id);
}
