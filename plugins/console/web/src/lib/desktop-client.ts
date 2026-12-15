import { DESKTOP_CLIENT_GLOBAL, type DesktopClientBridge } from "@yesimbot/contracts/platforms";

import type { ChatMessage } from "../../../src/shared/chat";

/** The desktop app's own settings, when this page is in its window; a browser has none. */
export function desktopClient(): DesktopClientBridge | undefined {
  return (globalThis as Record<string, unknown>)[DESKTOP_CLIENT_GLOBAL] as DesktopClientBridge | undefined;
}

/**
 * Bot messages in `after` that `before` (the same conversation's previous snapshot) did not have, handed to the desktop
 * app, which shows them when its window is not in front. Nothing in a browser, or on the first snapshot.
 */
export function announceReplies(before: readonly ChatMessage[] | undefined, after: readonly ChatMessage[]): void {
  const client = desktopClient();
  if (!client?.notify || !before) return;
  const known = new Set(before.map((message) => message.id));
  for (const message of after) {
    if (message.role !== "bot" || known.has(message.id)) continue;
    const body = message.text.trim() || (message.attachments ?? []).map((file) => file.name).join("、");
    void client.notify(message.sender ?? "AnonHub", body).catch(() => undefined);
  }
}
