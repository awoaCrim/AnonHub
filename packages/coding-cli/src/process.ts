import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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
  if (process.platform === "linux") return linuxProcess(pid, bootId())?.started;
  if (process.platform !== "win32") return (await processTable()).get(pid)?.started;
  const { stdout } = await run("powershell", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToFileTimeUtc() }`,
  ]);
  return stdout.trim() || undefined;
}

/** `other`: there is no such process, or the ID belongs to another one by now; nothing was signalled. */
export type Ending = { readonly state: "ended" | "other" } | { readonly state: "running"; readonly detail?: string };

/**
 * Ends a process and everything it started: asked first, killed after a grace period. `started` tells which process is
 * meant (`startedAt`); without it, a child of this script, whose ID stays its own until the script has seen it end.
 */
export async function terminate(pid: number, started?: string): Promise<Ending> {
  if (process.platform === "win32") return started === undefined ? taskkill(pid) : terminateWindows(pid, started);
  const table = await processTable();
  const root = table.get(pid);
  if (!root || (started !== undefined && root.started !== started)) return { state: "other" };
  const tree = descendants(pid, table).map((each) => ({ pid: each, started: table.get(each)!.started }));
  const pids = tree.map((each) => each.pid);
  for (const each of pids) signal(each, "SIGTERM");
  if (await goneWithin(pids, STOP_GRACE_MS)) return { state: "ended" };
  // An ID that came free meanwhile may already be another program's.
  const now = await processTable();
  for (const each of tree) if (now.get(each.pid)?.started === each.started) signal(each.pid, "SIGKILL");
  return { state: (await goneWithin(pids, STOP_GRACE_MS)) ? "ended" : "running" };
}

async function taskkill(pid: number): Promise<Ending> {
  const { code } = await run("taskkill", ["/pid", String(pid), "/t", "/f"]);
  return (await goneWithin([pid], STOP_GRACE_MS)) ? { state: "ended" } : { state: "running", detail: `taskkill 退出码 ${code}` };
}

/** One PowerShell looks and ends: the handle it holds keeps the ID from going to another process in between. */
async function terminateWindows(pid: number, started: string): Promise<Ending> {
  if (!Number.isSafeInteger(pid) || !/^\d+$/.test(started)) return { state: "other" };
  const { code, stdout, stderr } = await run("powershell", [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
if (!$p) { 'other'; exit 0 }
$handle = $p.Handle
if (!$handle) { exit 1 }
if ($p.StartTime.ToFileTimeUtc() -ne ${started}) { 'other'; exit 0 }
taskkill.exe /pid ${pid} /t /f *> $null
$code = $LASTEXITCODE
if ($p.WaitForExit(${STOP_GRACE_MS})) { 'ended' } else { "running $code" }
exit 0`,
  ]);
  const [state, detail] = stdout.trim().split(" ");
  if (code !== 0 || (state !== "other" && state !== "ended" && state !== "running"))
    throw new Error(`没能停止进程 ${pid}：${stderr.trim() || `退出码 ${code}`}`);
  return state === "running" ? { state, detail: `taskkill 退出码 ${detail}` } : { state };
}

/** Every process with its parent and when it started. Linux tells in /proc; elsewhere `ps` does. */
async function processTable(): Promise<Map<number, { parent: number; started: string }>> {
  if (process.platform === "linux") {
    const boot = bootId();
    return new Map(
      readdirSync("/proc").flatMap((name) => {
        const row = /^\d+$/.test(name) ? linuxProcess(Number(name), boot) : undefined;
        return row ? [[Number(name), row] as const] : [];
      }),
    );
  }
  const { code, stdout, stderr } = await run("ps", ["-A", "-o", "pid=,ppid=,lstart="]);
  if (code !== 0) throw new Error(`ps 失败：${stderr.trim()}`);
  const rows = stdout.split("\n").flatMap((line) => {
    const [, pid, parent, started] = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line) ?? [];
    return started ? [[Number(pid), { parent: Number(parent), started }] as const] : [];
  });
  return new Map(rows);
}

/** Ticks since the machine started say when a process did, so the start of the machine is part of it. */
function bootId(): string {
  return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
}

function linuxProcess(pid: number, boot: string): { parent: number; started: string } | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    // It ended, before the file was opened or while it was read; or /proc hides it (hidepid), so it is another user's.
    if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
  // The name, in brackets, may hold spaces and brackets itself; the fields after it start with the state (proc(5), 3).
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return { parent: Number(fields[1]), started: `${boot}:${fields[19]}` };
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
    const { code } = error as NodeJS.ErrnoException;
    // ESRCH: it ended by itself. EPERM: it runs as another user, out of this script's reach.
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

async function goneWithin(pids: readonly number[], ms: number): Promise<boolean> {
  for (const until = now() + ms; ; await sleep(50)) {
    if (!pids.some((pid) => signal(pid, 0))) return true;
    if (now() >= until) return false;
  }
}
