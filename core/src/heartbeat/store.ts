import { dayKey, ensureTables, newId, stateDb, type Clock } from "@yesimbot/foundation";

import type { HeartbeatLimits, NoticeCount } from "./gate.js";

const DAY_MS = 24 * 60 * 60 * 1_000;

const DDL = [
  `CREATE TABLE IF NOT EXISTS heartbeat_preferences (
    channel TEXT NOT NULL PRIMARY KEY,
    quiet_start TEXT,
    quiet_end TEXT,
    daily_notices INTEGER,
    cooldown_minutes INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS heartbeat_findings (
    id TEXT NOT NULL PRIMARY KEY,
    channel TEXT NOT NULL,
    topic TEXT,
    text TEXT,
    told INTEGER NOT NULL,
    at INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS heartbeat_findings_by_channel ON heartbeat_findings (channel, at)",
] as const;

/** A finding the conversation's bot has heard of: told to the person, or judged not worth telling. */
export interface SettledFinding {
  readonly topic: string;
  readonly text: string;
  readonly told: boolean;
  readonly at: number;
}

/** A conversation's own choices; an absent one follows the settings. */
export type HeartbeatPreferences = Partial<HeartbeatLimits>;

/** What heartbeats keep, by conversation: the notification preferences and what was told. What they look after is the pinned list. */
export class HeartbeatStore {
  private ready = false;

  public constructor(private readonly clock: Clock) {}

  public preferences(channel: string): HeartbeatPreferences {
    const row = this.db()
      .prepare(
        "SELECT quiet_start AS quietStart, quiet_end AS quietEnd, daily_notices AS dailyNotices, cooldown_minutes AS cooldownMinutes FROM heartbeat_preferences WHERE channel = ?",
      )
      .get(channel) as Record<keyof HeartbeatLimits, string | number | null> | undefined;
    return Object.fromEntries(Object.entries(row ?? {}).filter(([, value]) => value !== null)) as HeartbeatPreferences;
  }

  public setPreferences(channel: string, next: HeartbeatPreferences): void {
    this.db()
      .prepare("INSERT OR REPLACE INTO heartbeat_preferences (channel, quiet_start, quiet_end, daily_notices, cooldown_minutes) VALUES (?, ?, ?, ?, ?)")
      .run(channel, next.quietStart ?? null, next.quietEnd ?? null, next.dailyNotices ?? null, next.cooldownMinutes ?? null);
  }

  /** One time the bot spoke, or chose not to, with everything it was about; without `findings` it spoke for itself. */
  public settle(channel: string, findings: readonly Pick<SettledFinding, "topic" | "text">[] | undefined, told: boolean): void {
    const at = this.clock.now();
    const insert = this.db().prepare("INSERT INTO heartbeat_findings (id, channel, topic, text, told, at) VALUES (?, ?, ?, ?, ?, ?)");
    for (const finding of findings ?? [undefined]) insert.run(newId(), channel, finding?.topic ?? null, finding?.text ?? null, Number(told), at);
  }

  /** What was last settled under this topic. */
  public last(channel: string, topic: string): SettledFinding | undefined {
    return this.findings("AND topic = ?", channel, topic, 1)[0];
  }

  /** The latest settled, newest first. */
  public recent(channel: string, limit: number): SettledFinding[] {
    return this.findings("AND topic IS NOT NULL", channel, limit);
  }

  public count(channel: string): NoticeCount {
    const now = this.clock.now();
    // Everything told at once is one time.
    const rows = this.db()
      .prepare("SELECT DISTINCT at FROM heartbeat_findings WHERE channel = ? AND told = 1 AND at > ? ORDER BY at DESC")
      .all(channel, now - 2 * DAY_MS) as { at: number }[];
    const today = dayKey(now, this.clock);
    return { today: rows.filter((row) => dayKey(row.at, this.clock) === today).length, ...(rows[0] ? { last: rows[0].at } : {}) };
  }

  private findings(where: string, ...values: (string | number)[]): SettledFinding[] {
    const rows = this.db()
      .prepare(`SELECT topic, text, told, at FROM heartbeat_findings WHERE channel = ? ${where} ORDER BY at DESC, rowid DESC LIMIT ?`)
      .all(...values) as { topic: string; text: string; told: number; at: number }[];
    return rows.map((row) => ({ ...row, told: row.told === 1 }));
  }

  private db() {
    if (!this.ready) {
      ensureTables("heartbeat", DDL);
      this.ready = true;
    }
    return stateDb();
  }
}
