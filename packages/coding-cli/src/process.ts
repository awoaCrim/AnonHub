import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { win32 } from "node:path";

import { now } from "./clock.js";
import { sleep } from "./values.js";

/** A short question to a CLI (its sessions, its quota) is given up after this long. */
const COMMAND_TIMEOUT_MS = 60_000;
/** What was asked to end has this long before it is killed. Core's computer client gives a stopped job 3 seconds. */
const STOP_GRACE_MS = 2000;

const LOCAL: Lookup = { platform: process.platform, env: process.env, exists: existsSync, read: (path) => readFileSync(path, "utf8") };

/** A program as it is started: never through a shell, so no argument is ever read as a command. */
export interface Program {
  file: string;
  args: string[];
}

/** Where a program is looked for; the tests give a Windows one. */
export interface Lookup {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists(path: string): boolean;
  read(path: string): string;
}

export interface Finished {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** The CLI is not installed on this computer, or its launcher is not one npm wrote. */
export class ProgramUnavailable extends Error {}

/**
 * How a CLI is started. On Windows npm installs a `.cmd` file, which only a shell can run and which would read quotes, %
 * and line breaks in a message as its own: what that file starts is run directly instead.
 */
export function resolveProgram(name: string, lookup: Lookup = LOCAL): Program {
  if (lookup.platform !== "win32") return { file: name, args: [] };
  const directories = (lookup.env.Path ?? lookup.env.PATH ?? "")
    .split(";")
    .map((directory) => directory.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);
  for (const directory of directories) {
    const native = win32.join(directory, `${name}.exe`);
    if (lookup.exists(native)) return { file: native, args: [] };
    const launcher = win32.join(directory, `${name}.cmd`);
    if (!lookup.exists(launcher)) continue;
    const target = /"%(?:~dp0|dp0%)\\?([^"]+\.(?:exe|[cm]?js))"\s+%\*/i.exec(lookup.read(launcher))?.[1];
    if (!target) throw new ProgramUnavailable(`${launcher} 不是 npm 生成的启动文件，无法启动 ${name}。`);
    const path = win32.join(directory, target);
    if (/\.exe$/i.test(target)) return { file: path, args: [] };
    const beside = win32.join(directory, "node.exe");
    return { file: lookup.exists(beside) ? beside : resolveProgram("node", lookup).file, args: [path] };
  }
  throw new ProgramUnavailable(`这台电脑上没有安装 ${name}。`);
}

export function start(name: string, args: readonly string[], cwd?: string): ChildProcessWithoutNullStreams {
  // A missing directory and a missing program are the same error to spawn.
  if (cwd !== undefined && !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`项目目录不存在：${cwd}`);
  const program = resolveProgram(name);
  return spawn(program.file, [...program.args, ...args], { cwd, shell: false, windowsHide: true, stdio: "pipe" });
}

/** Runs a command to its end; a non-zero exit code is the caller's to read. */
export function run(name: string, args: readonly string[], cwd?: string): Promise<Finished> {
  return new Promise((resolve, reject) => {
    const child = start(name, args, cwd);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${name} ${args[0] ?? ""} 超过 ${COMMAND_TIMEOUT_MS / 1000} 秒没有结束`));
    }, COMMAND_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    // The command may end without reading its input.
    child.stdin.on("error", () => {});
    child.stdin.end();
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(startError(name, error));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
    });
  });
}

/** What a failed start says. */
export function startError(name: string, error: NodeJS.ErrnoException): Error {
  return error.code === "ENOENT" ? new ProgramUnavailable(`这台电脑上没有安装 ${name}。`) : error;
}

/**
 * When a process started, as the system words it: with the ID it names one process, while the ID alone may belong to
 * another by now. Undefined when there is no such process.
 */
export async function startedAt(pid: number): Promise<string | undefined> {
  if (process.platform !== "win32") return (await processTable()).get(pid)?.started;
  const { stdout } = await run("powershell", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToFileTimeUtc() }`,
  ]);
  return stdout.trim() || undefined;
}

/** Ends a process and everything it started: asked first, killed after a grace period. Whether it is gone. */
export async function terminate(pid: number): Promise<boolean> {
  if (process.platform === "win32") {
    await run("taskkill", ["/pid", String(pid), "/t", "/f"]);
    return goneWithin([pid], STOP_GRACE_MS);
  }
  const tree = descendants(pid, await processTable());
  for (const each of tree) signal(each, "SIGTERM");
  if (await goneWithin(tree, STOP_GRACE_MS)) return true;
  for (const each of tree) signal(each, "SIGKILL");
  return goneWithin(tree, STOP_GRACE_MS);
}

async function processTable(): Promise<Map<number, { parent: number; started: string }>> {
  const { code, stdout, stderr } = await run("ps", ["-A", "-o", "pid=,ppid=,lstart="]);
  if (code !== 0) throw new Error(`ps 失败：${stderr.trim()}`);
  const rows = stdout.split("\n").flatMap((line) => {
    const [, pid, parent, started] = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line) ?? [];
    return started ? [[Number(pid), { parent: Number(parent), started }] as const] : [];
  });
  return new Map(rows);
}

function descendants(pid: number, table: Map<number, { parent: number }>): number[] {
  const children = [...table].filter(([, row]) => row.parent === pid).map(([child]) => child);
  return [pid, ...children.flatMap((child) => descendants(child, table))];
}

function signal(pid: number, name: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, name);
    return true;
  } catch (error) {
    // ESRCH: it ended by itself.
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function goneWithin(pids: readonly number[], ms: number): Promise<boolean> {
  for (const until = now() + ms; ; await sleep(50)) {
    if (!pids.some((pid) => signal(pid, 0))) return true;
    if (now() >= until) return false;
  }
}
