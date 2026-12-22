import { stat } from "node:fs/promises";

import { quotaOrNone, type Report } from "../adapter.js";
import { now } from "../clock.js";
import { readRange } from "../files.js";
import { LineSplitter, parseObject } from "../jsonl.js";
import type { Json, Outcome, Timing } from "../protocol.js";
import { clip, sleep } from "../values.js";
import { agents, busy, usage, waitingOn, type Agent } from "./cli.js";
import { cacheExpiry, endedBy, openQuestions } from "./transcript.js";

/** How often the transcript is looked at. */
const READ_MS = 500;

export interface Follow {
  sessionId: string;
  file: string;
  /** The turn's rows begin at this byte. */
  from: number;
  /** A turn just sent has to write something before its silence means that it ended. */
  sent: boolean;
  /** Rows before `from`, which may hold the question the session waits on. */
  earlier?: readonly Json[];
  /** Rows a copied session took over from the one it was copied from. */
  copied?: ReadonlySet<unknown>;
}

/** Forwards what a session's turn writes until it ended or asks something. */
export async function follow(turn: Follow, timing: Timing, report: Report): Promise<Outcome> {
  const started = now();
  const lines = new LineSplitter();
  const seen = (turn.earlier ?? []).filter(spokenRow);
  let position = turn.from;
  let grewAt = started;
  let grew = false;
  let cache: number | null = null;
  let agent: Agent | undefined;
  let askAgentsAt = 0;
  for (;;) {
    // Asked before the transcript is read: a session writes its last lines and then stops being busy, so whoever is seen
    // idle here has them all in the file. The other way round they are missed when they come while the CLI answers.
    if (now() >= askAgentsAt) {
      agent = (await agents()).find((row) => row.sessionId === turn.sessionId);
      askAgentsAt = now() + timing.pollMs;
    }
    const { size } = await stat(turn.file);
    const added = size > position ? lines.push(await readRange(turn.file, position, size)) : [];
    position = Math.max(position, size);
    for (const line of added) {
      const row = parseObject(line);
      if (!row) report.diagnostic(`会话记录里有一行不是 JSON 对象：${clip(line, 200)}`);
      if (!row || !spokenRow(row) || turn.copied?.has(row.uuid)) continue;
      report.event(row);
      seen.push(row);
      grewAt = now();
      grew = true;
      cache = cacheExpiry([row]) ?? cache;
    }
    const open = openQuestions(seen);
    const questions = open.length ? open : await waitingOn(agent);
    const quiet = now() - grewAt;
    if (questions.length) {
      if (quiet >= timing.askSettleMs) {
        report.ask(questions);
        report.info(cache, await quotaOrNone(usage, report.diagnostic));
        return { reason: "asking" };
      }
    } else if (!busy(agent) && quiet >= timing.settleMs && (grew || !turn.sent || now() - started >= timing.startGraceMs)) {
      report.info(cache, await quotaOrNone(usage, report.diagnostic));
      return endedBy(seen.at(-1), !!agent);
    }
    await sleep(Math.min(timing.pollMs, READ_MS));
  }
}

function spokenRow(row: Json): boolean {
  return row.type === "user" || row.type === "assistant";
}
