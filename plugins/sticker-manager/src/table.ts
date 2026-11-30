import { ensureTables, stateDb } from "@yesimbot/foundation";

import type { StickerRowQuery, StickerTable } from "./store.js";
import type { StickerRow } from "./types.js";

/** Sticker rows in the shared SQLite database (convention 08). */
export const STICKER_TABLE = "sticker_manager_items";

/** What came after the first layout: description, switched off, in the bin. A row without one has none of them. */
export const STICKER_NOTES_TABLE = "sticker_manager_notes";

/** The newest sends per conversation, which the repeat guard reads. */
export const STICKER_SENDS_TABLE = "sticker_manager_sends";

/** How many sends one conversation keeps; more than the repeat window needs. */
const SENDS_KEPT = 50;

// `tags` stays in the first table because it is NOT NULL there; nothing reads it, every new row writes "[]".
const DDL = [
  `CREATE TABLE IF NOT EXISTS ${STICKER_TABLE} (
    id TEXT NOT NULL PRIMARY KEY,
    content_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    category TEXT NOT NULL,
    tags TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    source TEXT NOT NULL,
    usage_count INTEGER NOT NULL,
    last_used_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS sticker_manager_items_scope ON ${STICKER_TABLE} (scope_key, content_id)`,
  `CREATE TABLE IF NOT EXISTS ${STICKER_NOTES_TABLE} (
    item_id TEXT NOT NULL PRIMARY KEY,
    description TEXT NOT NULL,
    disabled INTEGER NOT NULL,
    deleted_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS ${STICKER_SENDS_TABLE} (
    channel_key TEXT NOT NULL,
    content_id TEXT NOT NULL,
    sent_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS sticker_manager_sends_channel ON ${STICKER_SENDS_TABLE} (channel_key)`,
] as const;

/** Row field to column of the items table; `source` holds JSON text. */
const ITEM_COLUMNS = {
  id: "id",
  contentId: "content_id",
  scopeKey: "scope_key",
  category: "category",
  mime: "mime",
  size: "size",
  source: "source",
  usageCount: "usage_count",
  lastUsedAt: "last_used_at",
  createdAt: "created_at",
  updatedAt: "updated_at",
} as const;

const ITEM_FIELDS = Object.keys(ITEM_COLUMNS) as ItemField[];
const NOTE_FIELDS = ["description", "disabled", "deletedAt"] as const;
const SELECT = [
  ...ITEM_FIELDS.map((field) => (ITEM_COLUMNS[field] === field ? field : `${ITEM_COLUMNS[field]} AS ${field}`)),
  "COALESCE(description, '') AS description",
  "COALESCE(disabled, 0) AS disabled",
  "deleted_at AS deletedAt",
].join(", ");
const FROM = `${STICKER_TABLE} LEFT JOIN ${STICKER_NOTES_TABLE} ON item_id = id`;

type ItemField = keyof typeof ITEM_COLUMNS;

type Stored = Record<string, string | number | null>;

/** The sticker tables; created on first use. */
export class SqliteStickerTable implements StickerTable {
  private ready = false;

  public async find(query: StickerRowQuery): Promise<StickerRow[]> {
    const { where, params } = filter(query);
    return (this.db().prepare(`SELECT ${SELECT} FROM ${FROM}${where} ORDER BY ${STICKER_TABLE}.rowid`).all(params) as Stored[]).map(fromStored);
  }

  /** A second row with the same `id` throws. */
  public async insert(row: StickerRow): Promise<void> {
    const db = this.db();
    const columns = ITEM_FIELDS.map((field) => ITEM_COLUMNS[field]);
    db.prepare(`INSERT INTO ${STICKER_TABLE} (${columns.join(", ")}, tags) VALUES (${columns.map((column) => `:${column}`).join(", ")}, '[]')`).run(
      itemValues(row, ITEM_FIELDS),
    );
    this.writeNotes(row.id, row);
  }

  public async update(query: StickerRowQuery & { id?: string }, patch: Partial<StickerRow>): Promise<number> {
    const itemFields = ITEM_FIELDS.filter((field) => patch[field] !== undefined);
    const noteFields = NOTE_FIELDS.filter((field) => patch[field] !== undefined);
    const rows = await this.find(query);
    if (rows.length === 0) return 0;
    if (itemFields.length > 0) {
      const { where, params } = filter(query);
      const stored = itemValues(patch, itemFields);
      this.db()
        .prepare(`UPDATE ${STICKER_TABLE} SET ${itemFields.map((field) => `${ITEM_COLUMNS[field]} = :set_${ITEM_COLUMNS[field]}`).join(", ")}${where}`)
        .run({ ...Object.fromEntries(itemFields.map((field) => [`set_${ITEM_COLUMNS[field]}`, stored[ITEM_COLUMNS[field]] ?? null])), ...params });
    }
    if (noteFields.length > 0) for (const row of rows) this.writeNotes(row.id, { ...row, ...patch });
    return rows.length;
  }

  public async remove(query: StickerRowQuery): Promise<number> {
    const rows = await this.find(query);
    const db = this.db();
    for (const row of rows) {
      db.prepare(`DELETE FROM ${STICKER_NOTES_TABLE} WHERE item_id = :id`).run({ id: row.id });
      db.prepare(`DELETE FROM ${STICKER_TABLE} WHERE id = :id`).run({ id: row.id });
    }
    return rows.length;
  }

  public async recentSends(channelKey: string, limit: number): Promise<string[]> {
    const rows = this.db()
      .prepare(`SELECT content_id AS contentId FROM ${STICKER_SENDS_TABLE} WHERE channel_key = :channelKey ORDER BY rowid DESC LIMIT :limit`)
      .all({ channelKey, limit }) as Array<{ contentId: string }>;
    return rows.map((row) => row.contentId);
  }

  public async recordSend(channelKey: string, contentId: string, sentAt: string): Promise<void> {
    const db = this.db();
    db.prepare(`INSERT INTO ${STICKER_SENDS_TABLE} (channel_key, content_id, sent_at) VALUES (:channelKey, :contentId, :sentAt)`).run({
      channelKey,
      contentId,
      sentAt,
    });
    db.prepare(
      `DELETE FROM ${STICKER_SENDS_TABLE} WHERE channel_key = :channelKey AND rowid NOT IN (SELECT rowid FROM ${STICKER_SENDS_TABLE} WHERE channel_key = :channelKey ORDER BY rowid DESC LIMIT :kept)`,
    ).run({ channelKey, kept: SENDS_KEPT });
  }

  private writeNotes(id: string, row: Pick<StickerRow, "description" | "disabled" | "deletedAt">): void {
    this.db()
      .prepare(`INSERT OR REPLACE INTO ${STICKER_NOTES_TABLE} (item_id, description, disabled, deleted_at) VALUES (:id, :description, :disabled, :deletedAt)`)
      .run({ id, description: row.description, disabled: row.disabled ? 1 : 0, deletedAt: row.deletedAt });
  }

  private db() {
    if (!this.ready) {
      ensureTables("sticker-manager", DDL);
      this.ready = true;
    }
    return stateDb();
  }
}

/** Equality on every given field; an empty query selects every row. */
function filter(query: StickerRowQuery & { id?: string }): { where: string; params: Record<string, string> } {
  const fields = (Object.keys(query) as Array<keyof typeof query>).filter((field) => query[field] !== undefined);
  return {
    where: fields.length ? ` WHERE ${fields.map((field) => `${ITEM_COLUMNS[field]} = :${ITEM_COLUMNS[field]}`).join(" AND ")}` : "",
    params: Object.fromEntries(fields.map((field) => [ITEM_COLUMNS[field], query[field] as string])),
  };
}

function itemValues(row: Partial<StickerRow>, fields: readonly ItemField[]): Stored {
  const stored: Stored = {};
  for (const field of fields) {
    const value = row[field];
    stored[ITEM_COLUMNS[field]] = value === undefined || value === null ? null : field === "source" ? JSON.stringify(value) : (value as string | number);
  }
  return stored;
}

function fromStored(stored: Stored): StickerRow {
  return {
    ...stored,
    disabled: stored.disabled === 1,
    source: JSON.parse(String(stored.source)) as StickerRow["source"],
  } as unknown as StickerRow;
}
