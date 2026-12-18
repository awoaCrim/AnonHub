import { execFile } from "node:child_process";
import { delimiter } from "node:path";

const MARK = "__ANONHUB_PATH__";
const TIMEOUT_MS = 10_000;

export type RunShell = (shell: string, args: string[], options: { timeout: number }, done: (error: Error | null, stdout: string) => void) => void;

/**
 * The PATH the person's login shell sets. On macOS an app started from Finder, the Dock or as a login item gets
 * launchd's bare PATH (/usr/bin:/bin:/usr/sbin:/sbin), so the programs the bot runs on this computer (claude, codex,
 * Homebrew's tools) are not found where a terminal finds them. Login and not interactive: an interactive shell may wait
 * for input or wrap itself in something else. Undefined when the shell fails or takes too long.
 */
export function loginShellPath(shell: string, run: RunShell = defaultRun): Promise<string | undefined> {
  return new Promise((resolve) => {
    // The mark keeps what the profile itself prints out of the value.
    run(shell, ["-l", "-c", `printf '%s%s' '${MARK}' "$PATH"`], { timeout: TIMEOUT_MS }, (error, stdout) => {
      const at = error ? -1 : stdout.lastIndexOf(MARK);
      resolve(at < 0 ? undefined : stdout.slice(at + MARK.length).trim() || undefined);
    });
  });
}

/** The login shell's entries first, then the ones only the app had; each once. */
export function mergePath(shell: string | undefined, current: string | undefined): string | undefined {
  if (!shell) return current;
  const entries = [...shell.split(delimiter), ...(current ?? "").split(delimiter)].filter(Boolean);
  return [...new Set(entries)].join(delimiter);
}

function defaultRun(shell: string, args: string[], options: { timeout: number }, done: (error: Error | null, stdout: string) => void): void {
  execFile(shell, args, { ...options, encoding: "utf8" }, (error, stdout) => done(error, stdout));
}
