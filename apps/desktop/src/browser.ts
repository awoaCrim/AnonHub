import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";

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

/** Executables of Chromium browsers the bot can drive over DevTools; anything else (Firefox, Safari) it cannot. */
const CHROMIUM_EXECUTABLES = new Set(["msedge.exe", "chrome.exe", "brave.exe", "vivaldi.exe", "thorium.exe"]);

/** Where Windows browsers install themselves, under a programs folder; their user data is beside `Application` in the local application data. */
const WINDOWS_PROGRAMS = [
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

/** User data directories by program name, where the install folder does not tell (a browser somewhere else). */
const WINDOWS_DATA: Readonly<Record<string, readonly string[]>> = {
  "msedge.exe": ["Microsoft", "Edge"],
  "chrome.exe": ["Google", "Chrome"],
  "brave.exe": ["BraveSoftware", "Brave-Browser"],
  "vivaldi.exe": ["Vivaldi"],
  "thorium.exe": ["Thorium"],
};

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
  const bases = [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA].filter((base): base is string => !!base);
  // Joined with the Windows separator whatever system the tests run on.
  return WINDOWS_PROGRAMS.flatMap((parts) => bases.map((base) => [base, ...parts].join("\\")));
}

/** Where the person's browser keeps their profile and says how to reach it; absent for a program that is no known browser. */
export function browserProfile(program: string, system: BrowserSystem = realSystem): string | undefined {
  if (system.platform === "win32") {
    const installed = WINDOWS_PROGRAMS.find((parts) => program.toLowerCase().endsWith(`\\${parts.join("\\")}`.toLowerCase()))?.slice(0, -2);
    const parts = installed ?? WINDOWS_DATA[basename(program.replaceAll("\\", "/")).toLowerCase()];
    return parts && system.env.LOCALAPPDATA ? [system.env.LOCALAPPDATA, ...parts, "User Data"].join("\\") : undefined;
  }
  const name = basename(program);
  if (system.platform === "darwin") {
    const folder = name.startsWith("Google Chrome")
      ? join("Google", name.slice("Google ".length))
      : name === "Brave Browser"
        ? join("BraveSoftware", "Brave-Browser")
        : /^(?:Microsoft Edge|Chromium|Vivaldi)/.test(name)
          ? name
          : undefined;
    return folder && join(system.home, "Library", "Application Support", folder);
  }
  if (program.startsWith("/snap/bin/chromium")) return join(system.home, "snap", "chromium", "common", "chromium");
  const command = name.replace(/-(?:stable|browser)$/, "");
  const folder = { "google-chrome": command, "microsoft-edge": command, chromium: command, vivaldi: command, brave: join("BraveSoftware", "Brave-Browser") }[
    command
  ];
  return folder && join(system.home, ".config", folder);
}

/** The browser's page where the person lets programs in; browsers open it only from their own address bar. */
export function inspectAddress(program: string): string {
  const name = basename(program.replaceAll("\\", "/")).toLowerCase();
  const scheme = /edge/.test(name) ? "edge" : name.startsWith("brave") ? "brave" : name.startsWith("vivaldi") ? "vivaldi" : "chrome";
  return `${scheme}://inspect/#remote-debugging`;
}
