import { ensureTables, errorFields, logger, newId, stateDb, transaction, type Clock } from "@yesimbot/foundation";
import { z } from "zod/v4";

import { refuse } from "./errors.js";
import type { CarriedEntry, MemoryEntry, MemoryNote, MemoryWrite } from "./types.js";

const log = logger("yesimbot.memory");

const SOURCES = z.array(z.string());

/** Shortest ID prefix that names an entry (what the bot is shown). */
export const SHORT_ID_LENGTH = 8;

const DDL = [
  `CREATE TABLE IF NOT EXISTS memory_notes (
    channel TEXT NOT NULL,
    topic TEXT NOT NULL,
    summary TEXT NOT NULL,
    PRIMARY KEY (channel, topic)
  )`,
  `CREATE TABLE IF NOT EXISTS memory_entries (
    id TEXT NOT NULL PRIMARY KEY,
    channel TEXT NOT NULL,
    topic TEXT NOT NULL,
    text TEXT NOT NULL,
    sources TEXT NOT NULL,
    revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (channel, topic) REFERENCES memory_notes (channel, topic)
  )`,
  "CREATE INDEX IF NOT EXISTS memory_entries_by_topic ON memory_entries (channel, topic)",
] as const;

const ENTRY = "id, channel, topic, text, sources, revision, created_at AS createdAt, updated_at AS updatedAt";

/**
 * Long-term memory: each conversation's notes, one per topic, made of entries that are added, replaced and removed one
 * by one. Every read and write names its conversation; nothing is shared between conversations.
 */
export class NoteStore {
  private ready = false;

  public constructor(private readonly clock: Clock) {}

  /** A conversation's notes, the latest changed first. */
  public notes(channel: string): MemoryNote[] {
    const entries = new Map<string, MemoryEntry[]>();
    for (const entry of this.select("WHERE channel = ? ORDER BY created_at, rowid", channel)) {
      const list = entries.get(entry.topic);
      if (list) list.push(entry);
      else entries.set(entry.topic, [entry]);
    }
    const rows = this.db().prepare("SELECT topic, summary FROM memory_notes WHERE channel = ?").all(channel) as { topic: string; summary: string }[];
    return rows
      .flatMap(({ topic, summary }) => {
        const list = entries.get(topic);
        // A note is its entries: a topic row without any says nothing.
        if (!list) return [];
        return { topic, summary, entries: list, updatedAt: Math.max(...list.map((entry) => entry.updatedAt)) };
      })
      .sort((left, right) => right.updatedAt - left.updatedAt || left.topic.localeCompare(right.topic));
  }

  /** Every conversation's entries, for the account holder. */
  public all(): MemoryEntry[] {
    return this.select("ORDER BY channel, topic, created_at, rowid");
  }

  /** Conversations with an entry changed since then. */
  public changedSince(since: number): string[] {
    const rows = this.db().prepare("SELECT DISTINCT channel FROM memory_entries WHERE updated_at >= ? ORDER BY channel").all(since);
    return (rows as { channel: string }[]).map((row) => row.channel);
  }

  /** Adds an entry, or puts it in the place of others. The same text under the same topic is kept once. */
  public write(input: MemoryWrite): MemoryEntry {
    const topic = topicName(input.topic);
    const text = input.text.trim();
    const summary = input.summary?.replace(/\s+/g, " ").trim();
    if (!topic || !text) throw refuse("memory_content_empty");
    return this.change(() => {
      const replaced = this.resolve(input.channel, input.replaces ?? []);
      const known = this.db().prepare("SELECT 1 FROM memory_notes WHERE channel = ? AND topic = ?").get(input.channel, topic);
      if (!known && !summary) throw refuse("memory_summary_required");
      if (summary)
        this.db()
          .prepare("INSERT INTO memory_notes (channel, topic, summary) VALUES (?, ?, ?) ON CONFLICT (channel, topic) DO UPDATE SET summary = excluded.summary")
          .run(input.channel, topic, summary);
      const same = this.select("WHERE channel = ? AND topic = ? AND text = ?", input.channel, topic, text)[0];
      if (same && !replaced.length) return same;
      const now = this.clock.now();
      const first = replaced[0];
      const entry: MemoryEntry = {
        id: first?.id ?? newId(),
        channel: input.channel,
        topic,
        text,
        sources: [...new Set([...replaced.flatMap((old) => old.sources), ...input.sources])],
        revision: (first?.revision ?? 0) + 1,
        createdAt: first?.createdAt ?? now,
        updatedAt: now,
      };
      for (const old of replaced) this.db().prepare("DELETE FROM memory_entries WHERE id = ?").run(old.id);
      this.insert(entry);
      return entry;
    });
  }

  /** Takes entries in as they are, times included, and does `finish` with it or not at all. */
  public adopt(entries: readonly CarriedEntry[], finish: () => void): void {
    this.change(() => {
      const note = this.db().prepare("INSERT INTO memory_notes (channel, topic, summary) VALUES (?, ?, ?) ON CONFLICT (channel, topic) DO NOTHING");
      for (const entry of entries) {
        const topic = topicName(entry.topic);
        note.run(entry.channel, topic, entry.summary);
        this.insert({ ...entry, topic });
      }
      finish();
    });
  }

  /** Removes entries of this conversation; a topic without entries goes too. */
  public forget(channel: string, ids: readonly string[]): string[] {
    return this.change(() => {
      const entries = this.resolve(channel, ids);
      for (const entry of entries) this.db().prepare("DELETE FROM memory_entries WHERE id = ?").run(entry.id);
      return entries.map((entry) => entry.id);
    });
  }

  /** The account holder's edit of one entry, against the revision they saw. */
  public edit(id: string, revision: number, text: string): MemoryEntry {
    return this.change(() => {
      const entry = this.current(id, revision);
      const next = { ...entry, text: text.trim(), revision: entry.revision + 1, updatedAt: this.clock.now() };
      this.db().prepare("UPDATE memory_entries SET text = ?, revision = ?, updated_at = ? WHERE id = ?").run(next.text, next.revision, next.updatedAt, id);
      return next;
    });
  }

  public remove(id: string, revision: number): void {
    this.change(() => void this.db().prepare("DELETE FROM memory_entries WHERE id = ?").run(this.current(id, revision).id));
  }

  public entry(id: string): MemoryEntry {
    const entry = this.select("WHERE id = ?", id)[0];
    if (!entry) throw refuse("memory_not_found");
    return entry;
  }

  private current(id: string, revision: number): MemoryEntry {
    const entry = this.entry(id);
    if (entry.revision !== revision) throw refuse("memory_revision_conflict");
    return entry;
  }

  /** One entry of this conversation, by ID or unique prefix. */
  public find(channel: string, id: string): MemoryEntry {
    return this.resolve(channel, [id])[0]!;
  }

  /** Entries of this conversation by ID or unique prefix; another conversation's is not found. */
  private resolve(channel: string, ids: readonly string[]): MemoryEntry[] {
    const found = ids.map((given) => {
      const id = given.trim();
      if (id.length < SHORT_ID_LENGTH) throw refuse("memory_id_too_short");
      const matches = this.select("WHERE channel = ? AND substr(id, 1, length(?)) = ? LIMIT 2", channel, id, id);
      if (matches.length !== 1) throw refuse(matches.length ? "memory_id_ambiguous" : "memory_not_found");
      return matches[0]!;
    });
    return [...new Map(found.map((entry) => [entry.id, entry])).values()];
  }

  private insert(entry: MemoryEntry): void {
    this.db()
      .prepare("INSERT INTO memory_entries (id, channel, topic, text, sources, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(entry.id, entry.channel, entry.topic, entry.text, JSON.stringify(entry.sources), entry.revision, entry.createdAt, entry.updatedAt);
  }

  private select(where: string, ...values: string[]): MemoryEntry[] {
    const rows = this.db()
      .prepare(`SELECT ${ENTRY} FROM memory_entries ${where}`)
      .all(...values) as unknown as (Omit<MemoryEntry, "sources"> & { sources: string })[];
    return rows.map((row) => ({ ...row, sources: sourcesOf(row.id, row.sources) }));
  }

  private change<T>(operation: () => T): T {
    const db = this.db();
    return transaction(db, () => {
      const result = operation();
      db.exec(
        "DELETE FROM memory_notes WHERE NOT EXISTS (SELECT 1 FROM memory_entries e WHERE e.channel = memory_notes.channel AND e.topic = memory_notes.topic)",
      );
      return result;
    });
  }

  private db() {
    if (!this.ready) {
      ensureTables("memory", DDL);
      this.ready = true;
    }
    return stateDb();
  }
}

/** The messages an entry came from; the entry itself still stands when they cannot be read. */
function sourcesOf(id: string, stored: string): string[] {
  try {
    return SOURCES.parse(JSON.parse(stored));
  } catch (error) {
    log.warn("memory.sources_unreadable", { id, ...errorFields(error) });
    return [];
  }
}

/** One spelling per topic: full- and half-width forms and runs of spaces do not make another. */
export function topicName(topic: string): string {
  return topic.normalize("NFKC").replace(/\s+/g, " ").trim();
}
