import type { Report } from "../adapter.js";
import { latest, sample } from "../files.js";
import { LineSplitter, parseObject } from "../jsonl.js";
import { start, startError, terminate } from "../process.js";
import type { Json, Outcome, RunArgs } from "../protocol.js";
import { clip, object, string } from "../values.js";
import { quotaOf, rolloutOf } from "./rollout.js";
import { forgetTurn, keepTurn, stopAsked } from "./turns.js";

/** Lines of what Codex logged that a failure quotes. */
const LOG_LINES = 8;
/** Exit codes a shell gives a program ended by SIGINT, SIGKILL and SIGTERM. */
const SIGNALLED: ReadonlySet<number | null> = new Set([130, 137, 143]);

/** Runs one turn through `codex exec`, whose events are forwarded as they come. */
export async function exec(args: RunArgs, message: string, project: string | undefined, report: Report): Promise<Outcome> {
  const child = start(
    "codex",
    [
      "exec",
      ...(args.id ? ["resume"] : []),
      "--json",
      "--skip-git-repo-check",
      ...(args.skipPermissions ? ["--dangerously-bypass-approvals-and-sandbox"] : []),
      ...(args.id ? [args.id] : []),
      "-",
    ],
    project,
  );
  let session = args.id;
  let kept = Promise.resolve();
  let completed = false;
  let failure: string | undefined;
  let interrupted = false;
  const errors: string[] = [];
  const logged: string[] = [];

  const keep = (id: string) => {
    if (child.pid === undefined) return;
    const { pid } = child;
    kept = kept.then(() => keepTurn(id, pid)).catch((error: unknown) => report.diagnostic(`没能记下 Codex 的进程，之后无法单独停止它：${String(error)}`));
  };
  const take = (event: Json) => {
    report.event(event);
    if (event.type === "thread.started" && string(event.thread_id) !== session) {
      session = string(event.thread_id);
      if (session) keep(session);
    }
    if (event.type === "turn.completed") completed = true;
    if (event.type === "turn.failed") failure = string(object(event.error).message) ?? "这一轮失败了。";
  };
  const output = (lines: readonly string[]) => {
    for (const line of lines) {
      const event = parseObject(line);
      if (event) take(event);
      else report.diagnostic(clip(line, 300));
    }
  };
  const log = (lines: readonly string[]) => {
    for (const line of lines) {
      logged.push(clip(line.trim(), 300));
      if (logged.length > LOG_LINES) logged.shift();
      // What it logs as an error says why a turn failed (an expired login, say).
      const error = /^\S+\s+ERROR\s+(.+)/.exec(line)?.[1]?.trim();
      if (error && errors.length < LOG_LINES && !errors.includes(clip(error, 300))) errors.push(clip(error, 300));
    }
  };
  // The job this script runs in was stopped: the turn ends with it.
  const interrupt = () => {
    interrupted = true;
    if (child.pid === undefined) return;
    void terminate(child.pid).catch((error: unknown) => {
      report.diagnostic(`没能停止 Codex 启动的全部进程：${String(error)}`);
      child.kill("SIGKILL");
    });
  };

  const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.on("error", (error: NodeJS.ErrnoException) => reject(startError("codex", error)));
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  const stdout = new LineSplitter();
  const stderr = new LineSplitter();
  child.stdout.on("data", (chunk: Buffer) => output(stdout.push(chunk)));
  child.stderr.on("data", (chunk: Buffer) => log(stderr.push(chunk)));
  // Codex may end before it read the message; its exit says why.
  child.stdin.on("error", () => {});
  child.stdin.end(message);
  if (session) keep(session);
  process.on("SIGTERM", interrupt);
  process.on("SIGINT", interrupt);
  try {
    const { code, signal } = await ended;
    output(stdout.end());
    log(stderr.end());
    await kept;
    const stopped = interrupted || signal !== null || SIGNALLED.has(code) || (!!session && (await stopAsked(session)));
    const file = session ? await rolloutOf(session) : undefined;
    report.info(null, file ? quotaOf(latest(await sample(file))) : null);
    if (completed && code === 0) return { reason: "completed" };
    if (stopped) return { reason: "stopped", detail: "Codex 的这一轮被停止了。" };
    const said = errors.length ? errors : logged;
    return { reason: "failed", detail: [failure ?? `codex 以退出码 ${code} 结束，这一轮没有完成。`, ...said].join("\n") };
  } finally {
    process.off("SIGTERM", interrupt);
    process.off("SIGINT", interrupt);
    if (session) await forgetTurn(session);
  }
}
