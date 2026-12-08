import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { app } from "electron";

/**
 * Starting with the person's sign-in. Windows and macOS keep it as a login item; Linux has none, so it is the XDG
 * autostart entry desktops read (the AppImage's own path when run as one, else the installed program).
 */
const ENTRY = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "autostart", "anonhub.desktop");

export function autostartEnabled(): boolean {
  return process.platform === "linux" ? existsSync(ENTRY) : app.getLoginItemSettings().openAtLogin;
}

export async function setAutostart(on: boolean, args: readonly string[]): Promise<void> {
  if (process.platform !== "linux") {
    app.setLoginItemSettings({ openAtLogin: on, args: [...args] });
    return;
  }
  if (!on) {
    await rm(ENTRY, { force: true });
    return;
  }
  const program = process.env.APPIMAGE || process.execPath;
  const exec = [program, ...args].map((part) => `"${part.replace(/(["`$\\])/g, "\\$1")}"`).join(" ");
  await mkdir(join(ENTRY, ".."), { recursive: true });
  await writeFile(ENTRY, ["[Desktop Entry]", "Type=Application", "Name=AnonHub", `Exec=${exec}`, "X-GNOME-Autostart-enabled=true", ""].join("\n"));
}
