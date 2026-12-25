import { AppError, ensureTables, newId, stateDb, type Clock } from "@yesimbot/foundation";

import { PIN_ERRORS } from "./errors.js";

/** Shortest ID prefix that names an item (what the bot is shown). */
export const SHORT_ID_LENGTH = 8;

const DDL = [
  `CREATE TABLE IF NOT EXISTS pins_items (
    id TEXT NOT NULL PRIMARY KEY,
    channel TEXT NOT NULL,
    kind TEXT NOT NULL,
    what TEXT NOT NULL,
    state TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS pins_items_by_channel ON pins_items (channel)",
] as const;

/**
 * `todo`: unfinished, looked after by the conversation's bot and its heartbeats; `rule`: how to do things until further
 * notice; `untold`: a heartbeat's finding the gate kept back, still to be told.
 */
export type PinKind = "todo" | "rule" | "untold";

export interface Pin {
  readonly id: string;
  readonly kind: PinKind;
  readonly what: string;
  /** How far it is and what it waits for; for an untold finding, the finding. */
  readonly state: string;
  readonly updatedAt: number;
}

/** Each conversation's list, named by `channelStorageDirectory`; it outlives the conversation's session files. */
export class PinStore {
  private ready = false;

  public constructor(private readonly clock: Clock) {}

  public list(channel: string): Pin[] {
    return this.db()
      .prepare("SELECT id, kind, what, state, updated_at AS updatedAt FROM pins_items WHERE channel = ? ORDER BY rowid")
      .all(channel) as unknown as Pin[];
  }

  /** How many the conversation's bot noted itself; what is still to be told is a heartbeat's. */
  public count(channel: string): number {
    const row = this.db().prepare("SELECT count(*) AS count FROM pins_items WHERE channel = ? AND kind != 'untold'").get(channel);
    return (row as { count: number }).count;
  }

  public add(channel: string, item: { kind: PinKind; what: string; state: string }): void {
    this.db()
      .prepare("INSERT INTO pins_items (id, channel, kind, what, state, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(newId(), channel, item.kind, item.what, item.state, this.clock.now());
  }

  /** `id`: a whole ID or the prefix the bot was shown. */
  public change(channel: string, id: string, patch: { kind?: PinKind; what?: string; state?: string }): void {
    const item = this.item(channel, id);
    // Under another name it would count as news and be told again (production, 2026-12-25).
    if (item.kind === "untold") throw new AppError(PIN_ERRORS.pin_untold, { effect: "none" });
    this.db()
      .prepare("UPDATE pins_items SET kind = ?, what = ?, state = ?, updated_at = ? WHERE id = ?")
      .run(patch.kind ?? item.kind, patch.what ?? item.what, patch.state ?? item.state, this.clock.now(), item.id);
  }

  public remove(channel: string, id: string): void {
    this.db().prepare("DELETE FROM pins_items WHERE id = ?").run(this.item(channel, id).id);
  }

  /** Keeps a finding to be told later; the same topic is kept once, as it is now. */
  public keepUntold(channel: string, topic: string, finding: string): void {
    this.dropUntold(channel, topic);
    this.add(channel, { kind: "untold", what: topic, state: finding });
  }

  public dropUntold(channel: string, topic: string): void {
    this.db().prepare("DELETE FROM pins_items WHERE channel = ? AND kind = 'untold' AND what = ?").run(channel, topic);
  }

  private item(channel: string, id: string): Pin {
    const found =
      id.length < SHORT_ID_LENGTH
        ? []
        : this.db()
            .prepare("SELECT id, kind, what, state, updated_at AS updatedAt FROM pins_items WHERE channel = ? AND substr(id, 1, length(?)) = ? LIMIT 2")
            .all(channel, id, id);
    if (found.length !== 1) throw new AppError(PIN_ERRORS.pin_missing, { effect: "none" });
    return found[0] as unknown as Pin;
  }

  private db() {
    if (!this.ready) {
      ensureTables("pins", DDL);
      this.ready = true;
    }
    return stateDb();
  }
}
