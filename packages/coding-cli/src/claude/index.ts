import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";

import { LISTED_SESSIONS, page, type Adapter, type Report } from "../adapter.js";
import { now } from "../clock.js";
import { latest, newestFirst, sample, walk } from "../files.js";
import { parseTranscript } from "../jsonl.js";
import type { ListedSession, Outcome, RunArgs, Timing } from "../protocol.js";
import { clip, oneLine, sleep } from "../values.js";
import {
  agents,
  agentsIfInstalled,
  confirmationNeeded,
  PROJECTS,
  rowsWithDirectory,
  startTurn,
  stateOf,
  stopAgent,
  transcriptOf,
  usage,
  waitingOn,
  type Agent,
} from "./cli.js";
import { follow } from "./follow.js";
import { cacheExpiry, messagesOf, openQuestions, titleOf } from "./transcript.js";

/** A session just started is looked for this often, this many times, in the CLI's list and among the transcripts. */
const APPEAR_MS = 250;
const APPEAR_TRIES = 40;
/** The time a stopped session has to leave the list of running ones. */
const STOPPED_TRIES = 20;

const NOT_FOUND: Outcome = { reason: "refused", detail: "没有找到这个会话。" };

export const claude: Adapter = {
  async list(project) {
    const known = new Map((await agentsIfInstalled()).map((agent) => [agent.sessionId, agent]));
    const sessions: ListedSession[] = [];
    for (const { file, at } of await newestFirst(await walk(PROJECTS, (name) => name.endsWith(".jsonl"), 1))) {
      if (sessions.length >= LISTED_SESSIONS) break;
      const id = basename(file, ".jsonl");
      const agent = known.get(id);
      const rows = await sample(file);
      const all = [...rows.head, ...rows.tail];
      const directory = agent?.cwd ?? rowsWithDirectory(all);
      if (!directory || (project && directory !== project)) continue;
      const expires = cacheExpiry(latest(rows));
      sessions.push({
        cli: "claude",
        id,
        name: agent?.name ?? titleOf(all),
        project: directory,
        state: stateOf(agent),
        lastActivity: at,
        ...(expires && expires > now() ? { cacheExpiresAt: expires } : {}),
      });
    }
    return sessions;
  },

  quota: usage,

  async read(id, before, limit) {
    const file = await transcriptOf(id);
    return file ? page(messagesOf(parseTranscript(await readFile(file, "utf8"))), before, limit) : undefined;
  },

  async stop(id) {
    const agent = (await agents()).find(named(id));
    const state = stateOf(agent);
    if (state === "closed") return { stopped: false, reason: "not_running", detail: "会话没有在运行。" };
    if (!agent?.id || agent.interactive) return { stopped: false, reason: "not_ours", detail: "这个会话开在主人的终端里，不能从这里停止。" };
    const { code, stdout, stderr } = await stopAgent(agent.id);
    for (let tries = 0; code === 0 && tries < STOPPED_TRIES; tries++) {
      if (stateOf((await agents()).find(named(id))) === "closed") return { stopped: true };
      await sleep(APPEAR_MS);
    }
    return { stopped: false, reason: "still_running", detail: clip(oneLine(stderr || stdout) || "claude stop 之后会话仍在运行。", 600) };
  },

  run: (args, timing, report) => (args.message ? send(args, args.message, timing, report) : watch(args, timing, report)),
};

async function watch(args: RunArgs, timing: Timing, report: Report): Promise<Outcome> {
  const agent = args.id ? (await agents()).find(named(args.id)) : undefined;
  if (!agent) return NOT_FOUND;
  const file = await transcriptOf(agent.sessionId);
  if (!file) return { reason: "refused", detail: "没有找到这个会话的记录。" };
  const rows = await sample(file);
  report.project(agent.cwd ?? rowsWithDirectory(rows.head));
  const state = stateOf(agent);
  if (state === "asking") {
    report.ask(await waitingOn(agent));
    return { reason: "asking" };
  }
  if (state !== "running") {
    report.info(cacheExpiry(latest(rows)), null);
    return { reason: "idle", detail: "会话现在没有在运行。" };
  }
  return follow({ sessionId: agent.sessionId, file, from: rows.size, sent: false, earlier: latest(rows) }, timing, report);
}

async function send(args: RunArgs, message: string, timing: Timing, report: Report): Promise<Outcome> {
  let agent = args.id ? (await agents()).find(named(args.id)) : undefined;
  let queued = args.queued;
  if (agent && !agent.interactive && stateOf(agent) === "running") {
    queued = true;
    report.project(agent.cwd);
    report.waiting();
    agent = await turnEnded(agent.sessionId, timing);
  }
  if (agent?.interactive) return { reason: "refused", detail: "这个会话开在主人的终端里，不能往里发消息；可以只监视。" };
  const state = stateOf(agent);
  const resume = agent?.sessionId ?? args.id;
  const file = resume ? await transcriptOf(resume) : undefined;
  if (resume && !agent && !file) return NOT_FOUND;
  const earlier = file ? parseTranscript(await readFile(file, "utf8")) : [];
  const open = openQuestions(earlier);
  if (queued && (state === "asking" || open.length)) {
    report.ask(open.length ? open : await waitingOn(agent));
    return { reason: "refused", detail: "消息排队时，它停下来向主人提问了；这条消息不是对问题的回答，没有发出。" };
  }
  const answers = state === "asking" || open.length > 0;
  // A background session has to end before it is resumed. One that does not goes on, and Claude Code resumes a copy.
  if (agent?.id && (state === "idle" || state === "asking")) await stopAgent(agent.id);
  const from = file ? (await stat(file)).size : 0;
  const project = args.project ?? agent?.cwd ?? rowsWithDirectory(earlier);
  report.project(project);
  report.sending();
  const { code, stdout, stderr } = await startTurn({
    message: answers ? `你刚才用 AskUserQuestion 提的问题被中断了，会话一直在等回答。这是主人对它的回答：\n${message}` : message,
    project,
    resume,
    name: args.name,
    keepsOptions: !!agent && !agent.interactive,
    skipPermissions: args.skipPermissions,
  });
  const printed = `${stdout}\n${stderr}`;
  if (code !== 0) {
    const confirm = confirmationNeeded(printed, project);
    return confirm ? { reason: "refused", detail: confirm } : { reason: "failed", detail: clip(oneLine(printed) || "claude 没有启动。", 600) };
  }
  // Claude names the session the turn runs in: the one resumed, a new one, or a copy when it could not take the one resumed.
  const short = /\bbackgrounded\b\W+([0-9a-f]{8})\b/.exec(printed)?.[1];
  const started = short ? await appearing(async () => (await agents()).find((row) => row.id === short)) : undefined;
  if (!started) return { reason: "failed", detail: clip(oneLine(printed) || "没有找到这一轮所在的会话。", 600) };
  const transcript = await appearing(() => transcriptOf(started.sessionId));
  if (!transcript) return { reason: "failed", detail: "没有找到这一轮所在会话的记录。" };
  report.session(started.sessionId);
  return follow(
    started.sessionId === resume
      ? { sessionId: resume, file: transcript, from, sent: true }
      : // A copy begins with the history it copied, which is no part of this turn.
        { sessionId: started.sessionId, file: transcript, from: 0, sent: true, copied: new Set(earlier.map((row) => row.uuid).filter(Boolean)) },
    timing,
    report,
  );
}

/**
 * Waits for a background session's turn to end and returns the session as it is then. It counts as busy while commands
 * it left in the background still run. Between two turns it may look idle for a moment, so it has to stay so: twice as
 * long as whoever watches that turn takes to see its end, or the next turn would be told as part of it.
 */
async function turnEnded(sessionId: string, timing: Timing): Promise<Agent | undefined> {
  let quietSince: number | undefined;
  for (;;) {
    const agent = (await agents()).find(named(sessionId));
    if (agent?.interactive) return agent;
    if (stateOf(agent) === "running") quietSince = undefined;
    else {
      quietSince ??= now();
      if (now() - quietSince >= timing.settleMs * 2) return agent;
    }
    await sleep(timing.pollMs);
  }
}

/** Asks until there is an answer; undefined after the last try. */
async function appearing<T>(look: () => Promise<T | undefined>): Promise<T | undefined> {
  for (let tries = 0; tries < APPEAR_TRIES; tries++) {
    const found = await look();
    if (found) return found;
    await sleep(APPEAR_MS);
  }
  return undefined;
}

function named(id: string): (agent: Agent) => boolean {
  return (agent) => agent.sessionId === id || agent.id === id;
}
