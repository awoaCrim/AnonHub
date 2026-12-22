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
  `CREATE TABLE IF NOT EXISTS heartbeat_notices (
    id TEXT NOT NULL PRIMARY KEY,
    channel TEXT NOT NULL,
    topic TEXT,
    sent_at INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS heartbeat_notices_by_channel ON heartbeat_notices (channel, sent_at)",
] as const;

/** Something a heartbeat told; `topic` is absent when the conversation's bot spoke for itself. */
export interface SentNotice {
  readonly topic?: string;
  readonly sentAt: number;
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

  public sent(channel: string, topic?: string): void {
    this.db()
      .prepare("INSERT INTO heartbeat_notices (id, channel, topic, sent_at) VALUES (?, ?, ?, ?)")
      .run(newId(), channel, topic ?? null, this.clock.now());
  }

  /** When this topic was told, if it was. */
  public toldAt(channel: string, topic: string): number | undefined {
    const row = this.db().prepare("SELECT MAX(sent_at) AS at FROM heartbeat_notices WHERE channel = ? AND topic = ?").get(channel, topic);
    return (row as { at: number | null }).at ?? undefined;
  }

  /** The latest told, newest first. */
  public recent(channel: string, limit: number): SentNotice[] {
    const rows = this.db()
      .prepare("SELECT topic, sent_at AS sentAt FROM heartbeat_notices WHERE channel = ? ORDER BY sent_at DESC, rowid DESC LIMIT ?")
      .all(channel, limit) as { topic: string | null; sentAt: number }[];
    return rows.map(({ topic, sentAt }) => ({ ...(topic === null ? {} : { topic }), sentAt }));
  }

  public count(channel: string): NoticeCount {
    const now = this.clock.now();
    const rows = this.db()
      .prepare("SELECT sent_at AS at FROM heartbeat_notices WHERE channel = ? AND sent_at > ? ORDER BY sent_at DESC")
      .all(channel, now - 2 * DAY_MS) as { at: number }[];
    const today = dayKey(now, this.clock);
    return { today: rows.filter((row) => dayKey(row.at, this.clock) === today).length, ...(rows[0] ? { last: rows[0].at } : {}) };
  }

  private db() {
    if (!this.ready) {
      ensureTables("heartbeat", DDL);
      this.ready = true;
    }
    return stateDb();
  }
}
