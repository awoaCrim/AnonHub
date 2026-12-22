// Why not the shared atomic write: see `clock.ts`.
// oxlint-disable-next-line no-restricted-imports
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { missing } from "../files.js";
import { parseObject } from "../jsonl.js";
import { startedAt, terminate } from "../process.js";
import type { StopResult } from "../protocol.js";
import { string } from "../values.js";

/** The turns this script started, one file per session beside it: `stop` runs in another process and has to find them. */
const DIRECTORY = join(dirname(process.argv[1]!), "codex-turns");

interface Turn {
  pid: number;
  /** When the process started: an ID alone may belong to another program by now. */
  started: string;
  /** A stop was asked for: the turn's end is no failure. */
  stopping?: true;
}

export async function keepTurn(session: string, pid: number): Promise<void> {
  const started = await startedAt(pid);
  // It ended already: there is nothing to stop.
  if (started) await write(session, { pid, started });
}

export async function forgetTurn(session: string): Promise<void> {
  await rm(fileOf(session), { force: true });
}

export async function stopAsked(session: string): Promise<boolean> {
  return (await read(session))?.stopping === true;
}

/** Ends a turn this script started, with everything the turn runs. */
export async function stopTurn(session: string, running: boolean): Promise<StopResult> {
  const turn = await read(session);
  if (turn) {
    // First, so that the script running the turn reads it when the turn ends.
    await write(session, { ...turn, stopping: true });
    const ending = await terminate(turn.pid, turn.started);
    if (ending.state === "ended") return { stopped: true };
    if (ending.state === "running")
      return {
        stopped: false,
        reason: "still_running",
        detail: `Codex 进程 ${turn.pid} 收到停止信号后仍在运行${ending.detail ? `（${ending.detail}）` : ""}。`,
      };
    await forgetTurn(session);
  }
  return running
    ? { stopped: false, reason: "not_ours", detail: "这一轮不是从这里发起的，不能从这里停止。" }
    : { stopped: false, reason: "not_running", detail: "会话没有在运行。" };
}

function fileOf(session: string): string {
  // The ID comes from outside; as a name it must stay in the directory.
  return join(DIRECTORY, `${encodeURIComponent(session)}.json`);
}

async function read(session: string): Promise<Turn | undefined> {
  const text = await readFile(fileOf(session), "utf8").catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (text === undefined) return undefined;
  const row = parseObject(text);
  const started = string(row?.started);
  if (!row || typeof row.pid !== "number" || !started) throw new Error(`${fileOf(session)} 不是有效的进程记录`);
  return { pid: row.pid, started, ...(row.stopping === true ? { stopping: true } : {}) };
}

/** Written whole: a stop may be reading it. */
async function write(session: string, turn: Turn): Promise<void> {
  await mkdir(DIRECTORY, { recursive: true });
  const file = fileOf(session);
  await writeFile(`${file}.${process.pid}.tmp`, JSON.stringify(turn));
  await rename(`${file}.${process.pid}.tmp`, file);
}
