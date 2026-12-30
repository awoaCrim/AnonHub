import { isOwnerChatDirectory } from "@yesimbot/contracts";
import { ensureTables, errorFields, logger, newId, stateDb, transaction, type Clock } from "@yesimbot/foundation";
import { z } from "zod/v4";

import { refuse } from "./errors.js";
import type { CarriedEntry, MemoryEntry, MemoryNote, MemorySource, MemoryWrite } from "./types.js";

const log = logger("yesimbot.memory");

/** A message of the entry's own conversation by its ID alone, another one's with its conversation. */
const SOURCES = z.array(z.union([z.string(), z.strictObject({ channel: z.string(), messageId: z.string() })]));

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
 * by one. An entry stays with the conversation it was written in, also when another one changes it, unless the owner's web chat had a part in it: then it is there. Every read and write names its conversations: one, or
 * all of the owner's, whose notes are then read as one.
 */
export class NoteStore {
  private ready = false;

  public constructor(private readonly clock: Clock) {}

  /** The notes of these conversations as one set, the latest changed first. */
  public notes(channels: readonly string[]): MemoryNote[] {
    const entries = new Map<string, MemoryEntry[]>();
    for (const entry of this.select(`WHERE ${among(channels)} ORDER BY created_at, rowid`, ...channels)) {
      const list = entries.get(entry.topic);
      if (list) list.push(entry);
      else entries.set(entry.topic, [entry]);
    }
    const rows = this.db()
      .prepare(`SELECT channel, topic, summary FROM memory_notes WHERE ${among(channels)}`)
      .all(...channels) as { channel: string; topic: string; summary: string }[];
    return [...entries]
      .map(([topic, list]) => {
        const latest = list.reduce((left, right) => (right.updatedAt > left.updatedAt ? right : left));
        // Every entry's topic has its row (the foreign key), one per conversation: the latest changed one speaks for the topic.
        const { summary } = rows.find((row) => row.topic === topic && row.channel === latest.channel)!;
        return { topic, summary, entries: list, updatedAt: latest.updatedAt };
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
    const channels = input.among ?? [input.channel];
    return this.change(() => {
      const replaced = this.resolve(channels, input.replaces ?? []);
      const known = this.notes(channels).find((note) => note.topic === topic);
      const line = summary || known?.summary;
      if (!line) throw refuse("memory_summary_required");
      const first = replaced[0];
      // What the web chat had a part in stays there, where the owner always reads it; an account can stop being theirs.
      const channel = [...replaced.map((entry) => entry.channel), input.channel].find(isOwnerChatDirectory) ?? first?.channel ?? input.channel;
      this.db()
        .prepare("INSERT INTO memory_notes (channel, topic, summary) VALUES (?, ?, ?) ON CONFLICT (channel, topic) DO UPDATE SET summary = excluded.summary")
        .run(channel, topic, line);
      const same = known?.entries.find((entry) => entry.text === text);
      if (same && !replaced.length) return same;
      const now = this.clock.now();
      const entry: MemoryEntry = {
        id: first?.id ?? newId(),
        channel,
        topic,
        text,
        sources: distinct([...replaced.flatMap((old) => old.sources), ...input.sources.map((messageId) => ({ channel: input.channel, messageId }))]),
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

  /** Removes entries of these conversations; a topic without entries goes too. */
  public forget(channels: readonly string[], ids: readonly string[]): string[] {
    return this.change(() => {
      const entries = this.resolve(channels, ids);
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

  /** One entry of these conversations, by ID or unique prefix. */
  public find(channels: readonly string[], id: string): MemoryEntry {
    return this.resolve(channels, [id])[0]!;
  }

  /** Entries of these conversations by ID or unique prefix; any other conversation's is not found. */
  private resolve(channels: readonly string[], ids: readonly string[]): MemoryEntry[] {
    const found = ids.map((given) => {
      const id = given.trim();
      if (id.length < SHORT_ID_LENGTH) throw refuse("memory_id_too_short");
      const matches = this.select(`WHERE ${among(channels)} AND substr(id, 1, length(?)) = ? LIMIT 2`, ...channels, id, id);
      if (matches.length !== 1) throw refuse(matches.length ? "memory_id_ambiguous" : "memory_not_found");
      return matches[0]!;
    });
    return [...new Map(found.map((entry) => [entry.id, entry])).values()];
  }

  private insert(entry: MemoryEntry): void {
    const sources = entry.sources.map((source) => (source.channel === entry.channel ? source.messageId : source));
    this.db()
      .prepare("INSERT INTO memory_entries (id, channel, topic, text, sources, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(entry.id, entry.channel, entry.topic, entry.text, JSON.stringify(sources), entry.revision, entry.createdAt, entry.updatedAt);
  }

  private select(where: string, ...values: string[]): MemoryEntry[] {
    const rows = this.db()
      .prepare(`SELECT ${ENTRY} FROM memory_entries ${where}`)
      .all(...values) as unknown as (Omit<MemoryEntry, "sources"> & { sources: string })[];
    return rows.map((row) => ({ ...row, sources: sourcesOf(row) }));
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
function sourcesOf({ id, channel, sources }: { id: string; channel: string; sources: string }): MemorySource[] {
  try {
    return SOURCES.parse(JSON.parse(sources)).map((source) => (typeof source === "string" ? { channel, messageId: source } : source));
  } catch (error) {
    log.warn("memory.sources_unreadable", { id, ...errorFields(error) });
    return [];
  }
}

function distinct(sources: readonly MemorySource[]): MemorySource[] {
  return [...new Map(sources.map((source) => [JSON.stringify([source.channel, source.messageId]), source])).values()];
}

function among(channels: readonly string[]): string {
  return `channel IN (${channels.map(() => "?").join(", ")})`;
}

/** One spelling per topic: full- and half-width forms and runs of spaces do not make another. */
export function topicName(topic: string): string {
  return topic.normalize("NFKC").replace(/\s+/g, " ").trim();
}
