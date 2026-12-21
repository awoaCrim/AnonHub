import { type ChildProcess, execFile, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";

import { httpFetch, systemClock } from "@yesimbot/foundation";

export const realSystem: BrowserSystem = {
  platform: process.platform,
  env: process.env,
  home: homedir(),
  exists: (path) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
  registry: (key, name) =>
    new Promise((resolve) => {
      execFile("reg", ["query", key, ...(name ? ["/v", name] : ["/ve"])], { windowsHide: true, timeout: 5_000 }, (error, stdout) => {
        const value = error ? undefined : /REG_(?:EXPAND_)?SZ[ \t]+(.+)/.exec(stdout)?.[1]?.trim();
        resolve(value ? value.replace(/%([^%]+)%/g, (whole, variable: string) => process.env[variable] ?? whole) : undefined);
      });
    }),
};

/** A browser that exits is started again after this long; none found is looked for again after `SEARCH_MS`. */
const RESTART_MS = 5_000;
const SEARCH_MS = 30_000;
/** How long a newly chosen browser may take to answer on its DevTools port. */
const READY_MS = 15_000;

/** Executables of Chromium browsers the bot can drive over DevTools; anything else (Firefox, Safari) it cannot. */
const CHROMIUM_EXECUTABLES = new Set(["msedge.exe", "chrome.exe", "brave.exe", "vivaldi.exe", "thorium.exe"]);

/** Where browsers are looked for; the real system by default, a fake one in tests. */
export interface BrowserSystem {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  exists(path: string): boolean;
  /** A Windows registry value (the key's default value without `name`), with `%VAR%` expanded. */
  registry(key: string, name?: string): Promise<string | undefined>;
}

/**
 * The bot's own browser: headless, with its own profile and DevTools only on loopback, so it never touches the
 * person's browser or desktop. It is the browser the person chose, or one found on this computer; it is restarted
 * when it exits while the app runs, and looked for again while none is found.
 */
export class BotBrowser {
  /** The browser in use; absent while none is found. */
  public executable?: string;
  private child?: ChildProcess;
  private stopped = false;
  private timer?: NodeJS.Timeout;

  public constructor(
    private readonly profile: string,
    private readonly port: number,
    /** The browser the person chose, if any. */
    private readonly chosen: () => string | undefined,
    /** Whether a browser is found changed. */
    private readonly changed: () => void,
    /** The browser could not be started or died with an error. */
    private readonly failed: (error: Error) => void,
  ) {}

  public async start(): Promise<void> {
    clearTimeout(this.timer);
    if (this.stopped) return;
    const chosen = this.chosen();
    const executable = chosen && realSystem.exists(chosen) ? chosen : await findBrowser();
    if (this.stopped || this.child) return;
    if (executable !== this.executable) {
      this.executable = executable;
      this.changed();
    }
    if (!executable) {
      this.timer = setTimeout(() => void this.start(), SEARCH_MS);
      return;
    }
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
      // A browser replaced on purpose (`restart`) is not started again here.
      if (this.child !== child) return;
      this.child = undefined;
      if (!this.stopped) this.timer = setTimeout(() => void this.start(), RESTART_MS);
    });
    child.once("error", (error) => this.failed(error));
  }

  /** Starts again with whichever browser `chosen` now gives; resolves whether it answers on its DevTools port. */
  public async restart(): Promise<boolean> {
    clearTimeout(this.timer);
    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, RESTART_MS))]);
    }
    await this.start();
    return this.executable !== undefined && (await this.answers());
  }

  public stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.child?.kill();
  }

  private async answers(): Promise<boolean> {
    const clock = systemClock();
    const deadline = clock.now() + READY_MS;
    while (clock.now() < deadline && this.child) {
      try {
        const response = await httpFetch(`http://127.0.0.1:${this.port}/json/version`, { purpose: "internal", timeoutMs: 2_000, maxBytes: 64 * 1024 });
        await response.cancel();
        if (response.ok) return true;
      } catch {
        // Not listening yet.
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return false;
  }
}

/**
 * A Chromium browser the bot can drive: on Windows the default browser when it is one, then the ones registered with
 * the system, then the usual install folders; elsewhere the usual applications and commands.
 */
export async function findBrowser(system: BrowserSystem = realSystem): Promise<string | undefined> {
  if (system.platform === "win32") return (await windowsRegistered(system)) ?? windowsFolders(system).find((path) => system.exists(path));
  if (system.platform === "darwin")
    return [
      "Google Chrome",
      "Microsoft Edge",
      "Chromium",
      "Brave Browser",
      "Vivaldi",
      "Google Chrome Beta",
      "Google Chrome Dev",
      "Google Chrome Canary",
      "Microsoft Edge Beta",
      "Microsoft Edge Dev",
      "Microsoft Edge Canary",
    ]
      .flatMap((name) => [join("/Applications", `${name}.app`), join(system.home, "Applications", `${name}.app`)])
      .map(appExecutable)
      .find((path) => system.exists(path));
  const folders = [...new Set([...(system.env.PATH ?? "").split(delimiter).filter(Boolean), "/usr/bin", "/snap/bin"])];
  return [
    "google-chrome",
    "google-chrome-stable",
    "microsoft-edge",
    "microsoft-edge-stable",
    "chromium",
    "chromium-browser",
    "brave-browser",
    "vivaldi-stable",
    "vivaldi",
  ]
    .flatMap((name) => folders.map((folder) => join(folder, name)))
    .find((path) => system.exists(path));
}

/** The program inside a macOS application bundle; any other path as it is. */
export function appExecutable(path: string): string {
  return path.endsWith(".app") ? join(path, "Contents", "MacOS", basename(path, ".app")) : path;
}

/** The default browser, then the browsers registered in App Paths, when they are Chromium browsers that exist. */
async function windowsRegistered(system: BrowserSystem): Promise<string | undefined> {
  const choice = "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations";
  const progId = (await system.registry(`${choice}\\https\\UserChoice`, "ProgId")) ?? (await system.registry(`${choice}\\http\\UserChoice`, "ProgId"));
  const command = progId ? await system.registry(`HKCR\\${progId}\\shell\\open\\command`) : undefined;
  const candidates = [command ? commandProgram(command) : undefined];
  for (const program of CHROMIUM_EXECUTABLES)
    for (const hive of ["HKCU", "HKLM"]) candidates.push(await system.registry(`${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${program}`));
  return candidates.find(
    (path): path is string => !!path && CHROMIUM_EXECUTABLES.has(basename(path.replaceAll("\\", "/")).toLowerCase()) && system.exists(path),
  );
}

/** The program a shell command starts: `"C:\…\chrome.exe" --single-argument %1` → `C:\…\chrome.exe`. */
function commandProgram(command: string): string | undefined {
  const text = command.trim();
  return text.startsWith('"') ? text.slice(1, text.indexOf('"', 1)) : /^(.+?\.exe)\b/i.exec(text)?.[1];
}

function windowsFolders(system: BrowserSystem): string[] {
  const env = system.env;
  const programs = [
    ["Microsoft", "Edge", "Application", "msedge.exe"],
    ["Google", "Chrome", "Application", "chrome.exe"],
    ["Chromium", "Application", "chrome.exe"],
    ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
    ["Vivaldi", "Application", "vivaldi.exe"],
    ["Microsoft", "Edge Beta", "Application", "msedge.exe"],
    ["Microsoft", "Edge Dev", "Application", "msedge.exe"],
    ["Microsoft", "Edge SxS", "Application", "msedge.exe"],
    ["Google", "Chrome Beta", "Application", "chrome.exe"],
    ["Google", "Chrome Dev", "Application", "chrome.exe"],
    ["Google", "Chrome SxS", "Application", "chrome.exe"],
  ];
  const bases = [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA].filter((base): base is string => !!base);
  // Joined with the Windows separator whatever system the tests run on.
  return programs.flatMap((parts) => bases.map((base) => [base, ...parts].join("\\")));
}
