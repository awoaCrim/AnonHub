import type { ReplyTime, ReplyTimeParts, ReplyTimes } from "@yesimbot/contracts";
import { ensureTables, stateDb, type Clock } from "@yesimbot/foundation";
import type { CoreEvents } from "koishi-plugin-yesimbot/kernel";

/** Days of replies kept and summed up. */
export const REPLY_TIME_DAYS = 7;

/** How many of the slowest replies the page lists. */
const SLOWEST = 3;

const DAY_MS = 86_400_000;

const DDL = [
  `CREATE TABLE IF NOT EXISTS usage_reply_times (
    turn_id TEXT NOT NULL PRIMARY KEY,
    received_at INTEGER NOT NULL,
    first_reply_ms INTEGER NOT NULL,
    held_ms INTEGER NOT NULL,
    queued_ms INTEGER NOT NULL,
    context_ms INTEGER NOT NULL,
    model_ms INTEGER NOT NULL,
    tools_ms INTEGER NOT NULL,
    send_ms INTEGER NOT NULL,
    tool TEXT,
    tool_ms INTEGER
  )`,
] as const;

const ADD = `INSERT OR REPLACE INTO usage_reply_times
  (turn_id, received_at, first_reply_ms, held_ms, queued_ms, context_ms, model_ms, tools_ms, send_ms, tool, tool_ms)
  VALUES (:turnId, :receivedAt, :firstReplyMs, :heldMs, :queuedMs, :contextMs, :modelMs, :toolsMs, :sendMs, :tool, :toolMs)`;

const READ = `SELECT received_at AS receivedAt, first_reply_ms AS firstReplyMs, held_ms AS heldMs, queued_ms AS queuedMs,
  context_ms AS contextMs, model_ms AS modelMs, tools_ms AS toolsMs, send_ms AS sendMs, tool, tool_ms AS toolMs
  FROM usage_reply_times WHERE received_at >= ? ORDER BY first_reply_ms`;

type TurnTiming = Parameters<CoreEvents["yesimbot/turn-timing"]>[0];
type Row = Omit<ReplyTime, "slowestTool"> & { tool: string | null; toolMs: number | null };

/** How long each chat message waited for its first reply. */
export class ReplyTimeLog {
  private ready = false;

  public constructor(private readonly clock: Clock) {}

  /** A turn that sent nothing is not kept: it says nothing about how long a reply takes. */
  public record(timing: TurnTiming): void {
    const { firstReplyMs, slowestTool, turnId, receivedAt, heldMs, queuedMs, contextMs, modelMs, toolsMs, sendMs } = timing;
    if (firstReplyMs === undefined) return;
    const db = this.db();
    db.prepare(ADD).run({
      turnId,
      receivedAt,
      firstReplyMs,
      heldMs,
      queuedMs,
      contextMs,
      modelMs,
      toolsMs,
      sendMs,
      tool: slowestTool?.name ?? null,
      toolMs: slowestTool?.ms ?? null,
    });
    db.prepare("DELETE FROM usage_reply_times WHERE received_at < ?").run(this.since());
  }

  public summary(): ReplyTimes | null {
    const rows = this.db().prepare(READ).all(this.since()) as unknown as Row[];
    if (!rows.length) return null;
    // The smallest time that at least this share of the replies kept to.
    const within = (share: number) => rows[Math.ceil(rows.length * share) - 1]!.firstReplyMs;
    const sum = (part: keyof ReplyTimeParts) => rows.reduce((total, row) => total + row[part], 0);
    return {
      days: REPLY_TIME_DAYS,
      count: rows.length,
      medianMs: within(0.5),
      p90Ms: within(0.9),
      parts: {
        heldMs: sum("heldMs"),
        queuedMs: sum("queuedMs"),
        contextMs: sum("contextMs"),
        modelMs: sum("modelMs"),
        toolsMs: sum("toolsMs"),
        sendMs: sum("sendMs"),
      },
      slowest: rows
        .slice(-SLOWEST)
        .reverse()
        .map(({ tool, toolMs, ...row }) => ({ ...row, ...(tool !== null && toolMs !== null ? { slowestTool: { name: tool, ms: toolMs } } : {}) })),
    };
  }

  private since(): number {
    return this.clock.now() - REPLY_TIME_DAYS * DAY_MS;
  }

  private db() {
    if (!this.ready) {
      ensureTables("usage", DDL);
      this.ready = true;
    }
    return stateDb();
  }
}
