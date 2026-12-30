import { readFile, stat } from "node:fs/promises";

import { LISTED_SESSIONS, page, type Adapter, type Report } from "../adapter.js";
import { now } from "../clock.js";
import { latest, newestFirst, readRange, sample } from "../files.js";
import { LineSplitter, parseObject, parseTranscript } from "../jsonl.js";
import type { ListedSession, Outcome, RunArgs, Timing } from "../protocol.js";
import { clip, oneLine, sleep } from "../values.js";
import { exec } from "./exec.js";
import { eventOf, messagesOf, metaOf, quotaOf, rolloutOf, rollouts, turnOpen } from "./rollout.js";
import { stopTurn } from "./turns.js";

/** A turn that has begun counts as running while its rollout was written this recently. */
const RUNNING_MS = 30_000;
/** A turn that is watched or waited for has lost its process once its rollout stays unwritten this long. */
const LOST_MS = 120_000;
/** How often a watched rollout is looked at. */
const READ_MS = 500;

const NOT_FOUND: Outcome = { reason: "refused", detail: "没有找到这个会话。" };

export const codex: Adapter = {
  async list(project) {
    const sessions: ListedSession[] = [];
    for (const { file, at } of await newestFirst(await rollouts())) {
      if (sessions.length >= LISTED_SESSIONS) break;
      const rows = await sample(file);
      const meta = metaOf(rows.head);
      if (!meta.id || !meta.project || (project && meta.project !== project)) continue;
      const first = messagesOf(rows.head).find((message) => message.role === "user");
      sessions.push({
        cli: "codex",
        id: meta.id,
        name: clip(oneLine(first?.text ?? ""), 80),
        project: meta.project,
        state: turnOpen([...rows.head, ...rows.tail]) && now() - at < RUNNING_MS ? "running" : "closed",
        lastActivity: at,
      });
    }
    return sessions;
  },

  /** What the newest session was told of the plan's use. */
  async quota() {
    const newest = (await newestFirst(await rollouts()))[0];
    return newest ? quotaOf(latest(await sample(newest.file))) : null;
  },

  async read(id, before, limit) {
    const file = await rolloutOf(id);
    return file ? page(messagesOf(parseTranscript(await readFile(file, "utf8"))), before, limit) : undefined;
  },

  async stop(id) {
    const file = await rolloutOf(id);
    return stopTurn(id, !!file && (await running(file)));
  },

  async run(args, timing, report) {
    const file = args.id ? await rolloutOf(args.id) : undefined;
    if (args.id && !file) return NOT_FOUND;
    if (!args.message) return file ? watch(file, timing, report) : NOT_FOUND;
    const project = args.project ?? (file ? metaOf((await sample(file)).head).project : undefined);
    report.project(project);
    if (file && (await running(file, LOST_MS))) {
      report.waiting();
      while (await running(file, LOST_MS)) await sleep(timing.pollMs);
    }
    report.sending();
    return exec(args satisfies RunArgs, args.message, project, report);
  },
};

async function running(file: string, writtenWithin = RUNNING_MS): Promise<boolean> {
  return turnOpen(latest(await sample(file))) && now() - (await stat(file)).mtimeMs < writtenWithin;
}

/** Follows a turn started elsewhere through its rollout. */
async function watch(file: string, timing: Timing, report: Report): Promise<Outcome> {
  const rows = await sample(file);
  report.project(metaOf(rows.head).project);
  if (!turnOpen(latest(rows))) {
    report.info(null, quotaOf(latest(rows)));
    return { reason: "idle", detail: "会话现在没有在运行。" };
  }
  const lines = new LineSplitter();
  for (let position = rows.size; ;) {
    const { size, mtimeMs } = await stat(file);
    const added = size > position ? lines.push(await readRange(file, position, size)) : [];
    position = Math.max(position, size);
    for (const line of added) {
      const row = parseObject(line);
      if (!row) report.diagnostic(`会话记录里有一行不是 JSON 对象：${clip(line, 200)}`);
      const event = row && eventOf(row);
      if (!event) continue;
      report.event(event);
      if (event.type !== "turn.completed" && event.type !== "turn.aborted") continue;
      report.info(null, quotaOf(latest(await sample(file))));
      return event.type === "turn.completed" ? { reason: "completed" } : { reason: "stopped", detail: "这一轮被打断了。" };
    }
    if (now() - mtimeMs > LOST_MS) return { reason: "stopped", detail: "会话没有再写入，进程可能已经不在了。" };
    await sleep(Math.min(timing.pollMs, READ_MS));
  }
}
