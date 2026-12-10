import { DESKTOP_CLIENT_GLOBAL, type DesktopClientBridge } from "@yesimbot/contracts/platforms";

/** The desktop app's own settings, when this page is in its window; a browser has none. */
export function desktopClient(): DesktopClientBridge | undefined {
  return (globalThis as Record<string, unknown>)[DESKTOP_CLIENT_GLOBAL] as DesktopClientBridge | undefined;
}
