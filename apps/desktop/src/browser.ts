import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RESTART_MS = 5_000;

/** Chromium browsers the bot can drive, most expected first: Edge ships with Windows, Chrome is most common elsewhere. */
function browserExecutable(): string | undefined {
  const candidates =
    process.platform === "win32"
      ? [process.env["ProgramFiles(x86)"], process.env.ProgramFiles, process.env.LOCALAPPDATA].flatMap((base) =>
          base ? [join(base, "Microsoft", "Edge", "Application", "msedge.exe"), join(base, "Google", "Chrome", "Application", "chrome.exe")] : [],
        )
      : process.platform === "darwin"
        ? [
            "Google Chrome.app/Contents/MacOS/Google Chrome",
            "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "Chromium.app/Contents/MacOS/Chromium",
          ].flatMap((app) => [join("/Applications", app), join(homedir(), "Applications", app)])
        : ["google-chrome", "google-chrome-stable", "microsoft-edge", "microsoft-edge-stable", "chromium", "chromium-browser"].flatMap((name) => [
            join("/usr/bin", name),
            join("/snap/bin", name),
          ]);
  return candidates.find((path) => existsSync(path));
}

/**
 * The bot's own browser: headless, with its own profile and DevTools only on loopback, so it never touches the
 * person's browser or desktop. It is restarted when it exits while the app runs.
 */
export class BotBrowser {
  private child?: ChildProcess;
  private stopped = false;
  private timer?: NodeJS.Timeout;

  public constructor(
    private readonly profile: string,
    private readonly port: number,
  ) {}

  public start(): void {
    const executable = browserExecutable();
    if (!executable || this.stopped) return;
    const child = spawn(
      executable,
      [
        "--headless=new",
        `--remote-debugging-port=${this.port}`,
        "--remote-debugging-address=127.0.0.1",
        `--user-data-dir=${this.profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "about:blank",
      ],
      { stdio: "ignore", windowsHide: true },
    );
    this.child = child;
    child.once("exit", () => {
      if (this.child === child) this.child = undefined;
      if (!this.stopped) this.timer = setTimeout(() => this.start(), RESTART_MS);
    });
    child.once("error", () => undefined);
  }

  public stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.child?.kill();
  }
}
