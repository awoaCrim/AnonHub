import { readFileSync } from "node:fs";
import { join } from "node:path";

import { type BrowserWindow, type Rectangle, screen } from "electron";

import { writePrivate } from "./local.js";
import { appLog } from "./log.js";

const FILE = "window.json";
const SAVE_MS = 500;

/** Where the window was and how large, as the person left it. */
interface WindowState {
  readonly bounds: Rectangle;
  readonly maximized: boolean;
}

/** The window's last place, if it still lies on a display (a monitor may have gone since). */
export function savedWindow(root: string): WindowState | undefined {
  let state: WindowState;
  try {
    state = JSON.parse(readFileSync(join(root, FILE), "utf8")) as WindowState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") appLog(`window state unreadable: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  const { x, y, width, height } = state.bounds ?? {};
  if (![x, y, width, height].every(Number.isFinite)) return undefined;
  const area = screen.getDisplayMatching(state.bounds).workArea;
  const visible = x < area.x + area.width && x + width > area.x && y < area.y + area.height && y + height > area.y;
  return visible ? state : undefined;
}

/** Keeps the window's place as it is moved, resized, maximized or hidden. */
export function rememberWindow(window: BrowserWindow, root: string): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (window.isDestroyed() || window.isMinimized()) return;
      const state: WindowState = { bounds: window.getNormalBounds(), maximized: window.isMaximized() };
      void writePrivate(join(root, FILE), state).catch((error: unknown) =>
        appLog(`window state not saved: ${error instanceof Error ? error.message : String(error)}`),
      );
    }, SAVE_MS);
  };
  window.on("resize", save);
  window.on("move", save);
  window.on("maximize", save);
  window.on("unmaximize", save);
  window.on("hide", save);
}
