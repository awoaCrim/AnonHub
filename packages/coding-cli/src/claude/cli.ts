import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { missing, walk } from "../files.js";
import { parseObject } from "../jsonl.js";
import { ProgramUnavailable, run, type Finished } from "../process.js";
import type { Json, Question, SessionState } from "../protocol.js";
import { clip, object, objects, oneLine, string } from "../values.js";
import { questionsOf } from "./transcript.js";

/** A session Claude Code knows: open in a terminal, or a background one. */
export interface Agent {
  /** The short ID `claude stop` takes; a session open in a terminal has none. */
  id?: string;
  sessionId: string;
  cwd?: string;
  name?: string;
  interactive: boolean;
  status?: string;
  state?: string;
  waitingFor?: string;
}

const DIRECTORY = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

export const PROJECTS = join(DIRECTORY, "projects");

export async function agents(): Promise<Agent[]> {
  const { code, stdout, stderr } = await run("claude", ["agents", "--json", "--all"]);
  if (code !== 0) throw new Error(`claude agents 失败：${oneLine(stderr || stdout)}`);
  const rows = JSON.parse(stdout || "[]") as unknown;
  if (!Array.isArray(rows)) throw new Error("claude agents 输出的不是列表");
  return objects(rows).flatMap((row) => {
    const sessionId = string(row.sessionId);
    if (!sessionId) return [];
    return [
      {
        id: string(row.id),
        sessionId,
        cwd: string(row.cwd),
        name: string(row.name),
        interactive: row.kind === "interactive",
        status: string(row.status),
        state: string(row.state),
        waitingFor: string(row.waitingFor),
      },
    ];
  });
}

/** The same, on a computer that may not have Claude Code: its old transcripts are still listed. */
export async function agentsIfInstalled(): Promise<Agent[]> {
  return agents().catch((error: unknown) => {
    if (error instanceof ProgramUnavailable) return [];
    throw error;
  });
}

export async function transcriptOf(sessionId: string): Promise<string | undefined> {
  return (await walk(PROJECTS, (name) => name === `${sessionId}.jsonl`, 1))[0];
}

export function stateOf(agent: Agent | undefined): SessionState {
  if (!agent) return "closed";
  if (agent.interactive) return agent.status === "busy" ? "running" : "terminal";
  if (agent.status === "waiting") return "asking";
  if (busy(agent)) return "running";
  // A background session whose process still lives has a status, even after its turn is done; a stopped one has none.
  return agent.status ? "idle" : "closed";
}

export function busy(agent: Agent | undefined): boolean {
  return agent?.status === "busy" && agent.state !== "done";
}

/** What a background session waits on: it asks in its job, not in its transcript. */
export async function waitingOn(agent: Agent | undefined): Promise<Question[]> {
  if (!agent?.id || agent.interactive || agent.status !== "waiting") return [];
  const file = join(DIRECTORY, "jobs", agent.id, "state.json");
  const text = await readFile(file, "utf8").catch((error: unknown) => {
    if (missing(error)) return "{}";
    throw error;
  });
  const job = parseObject(text);
  if (!job) throw new Error(`${file} 不是 JSON 对象`);
  const questions = questionsOf(object(job.block));
  return questions.length ? questions : [{ question: string(job.needs) ?? agent.waitingFor ?? "它在等主人回答。", options: [] }];
}

/** How much of the plan is used and when it resets; the advice Claude Code prints after that is left out. */
export async function usage(): Promise<string | null> {
  const { code, stdout, stderr } = await run("claude", ["-p", "/usage", "--no-session-persistence"]);
  if (code !== 0) throw new Error(`claude /usage 失败：${clip(stderr.trim() || stdout.trim(), 300) || `退出码 ${code}`}`);
  const text = stdout.trim();
  const used = text.split("\n").filter((line) => /\d+% used/.test(line));
  return used.length ? used.join("\n") : text ? clip(text, 600) : null;
}

export function stopAgent(id: string): Promise<Finished> {
  return run("claude", ["stop", id]);
}

export interface Start {
  message: string;
  project?: string;
  /** The session to go on in. */
  resume?: string;
  name?: string;
  /** A background session keeps the options it was started with; any passed again would start a copy of it. */
  keepsOptions: boolean;
  skipPermissions: boolean;
}

/** Starts a turn in the background; its output names the session's short ID. */
export function startTurn(turn: Start): Promise<Finished> {
  const options = turn.keepsOptions
    ? []
    : [...(turn.skipPermissions ? ["--permission-mode", "bypassPermissions"] : []), ...(turn.name ? ["-n", turn.name] : [])];
  const message = turn.message.startsWith("-") ? ` ${turn.message}` : turn.message;
  return run("claude", ["--bg", ...options, ...(turn.resume ? ["--resume", turn.resume] : []), message], turn.project);
}

/**
 * What the user has to answer once on this computer before Claude Code starts there; undefined for any other failure.
 * The answers live in the user's own Claude Code settings, which this script never writes.
 */
export function confirmationNeeded(printed: string, project: string | undefined): string | undefined {
  if (/accepting the disclaimer/i.test(printed))
    return "Claude Code 在这台电脑上还没有接受过免确认模式的说明。请主人在这台电脑的终端里运行一次 claude --dangerously-skip-permissions 并接受，或在控制台关闭「编程会话免确认」，然后再发。";
  if (/not trusted/i.test(printed))
    return `Claude Code 还没有信任这个目录。请主人在这台电脑的终端里进入 ${project ?? "项目目录"}，运行一次 claude 并接受信任提示，然后再发。`;
  return undefined;
}

export function rowsWithDirectory(rows: readonly Json[]): string | undefined {
  return rows.map((row) => string(row.cwd)).find(Boolean);
}
