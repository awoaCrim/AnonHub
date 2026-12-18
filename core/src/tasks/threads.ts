import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import { newId, readJson, systemClock, withPathLock, writeJsonAtomic, type Clock } from "@yesimbot/foundation";

/** How long a session's title may be. */
export const THREAD_TITLE_MAX = 40;

/**
 * A session of a bot (user, 2026-12-18), as Claude Code's, Codex's and pi's are: the main bot opens one with a title of
 * its own for a piece of work and hands it more of that work later, round after round, each round a task. It belongs to
 * the bot, not to a conversation: any conversation of the main bot may carry it on. One made in a group's conversation
 * is marked with that group. A pi session keeps its conversation and the prompt it runs with; a Claude Code / Codex
 * one, the CLI's session on the bot's computer.
 */
export interface TaskThread {
  readonly id: string;
  readonly agent: string;
  title: string;
  /** The group it was made in. */
  readonly group?: string;
  readonly createdAt: number;
  updatedAt: number;
  /** The pi conversation its rounds run in, once one ran. */
  conversation?: string;
  /** The system prompt its rounds share until the next compaction, for the provider's prompt cache. */
  prefix?: string;
  /** How full its conversation was when its latest round ended: the last request's input against the model's window. */
  contextFill?: number;
  /** When its latest round ended: an idle session is compacted before it carries on. */
  ranAt?: number;
  /** The Claude Code / Codex session its rounds run in, once one ran. */
  cliSession?: string;
  /** When it was put away (user, 2026-12-18: archived, never deleted): lists leave it out; carrying it on brings it back. */
  archivedAt?: number;
}

/** The instance's sessions, in `tasks/threads.json`: read once and rewritten whole. */
export class ThreadStore {
  private rows?: TaskThread[];
  constructor(
    private readonly path: string,
    private readonly clock: Clock = systemClock(),
  ) {}
  async list(): Promise<TaskThread[]> {
    return [...(await this.load())];
  }
  async get(id: string): Promise<TaskThread | undefined> {
    return (await this.load()).find((row) => row.id === id);
  }
  create(agent: string, title: string, group?: string): Promise<TaskThread> {
    return withPathLock(this.lock(), async () => {
      const now = this.clock.now();
      const row: TaskThread = { id: newId(), agent, title, ...(group ? { group } : {}), createdAt: now, updatedAt: now };
      await this.write([...(await this.load()), row]);
      return row;
    });
  }
  /** Changes a session; undefined when it is gone. `touch`: the change is work in it, which makes it recent. */
  update(id: string, change: (row: TaskThread) => void, touch = true): Promise<TaskThread | undefined> {
    return withPathLock(this.lock(), async () => {
      const rows = await this.load();
      const current = rows.find((row) => row.id === id);
      if (!current) return undefined;
      const row = structuredClone(current);
      change(row);
      if (touch) row.updatedAt = this.clock.now();
      await this.write(rows.map((item) => (item === current ? row : item)));
      return row;
    });
  }
  async remove(id: string): Promise<boolean> {
    return withPathLock(this.lock(), async () => {
      const rows = await this.load();
      if (!rows.some((row) => row.id === id)) return false;
      await this.write(rows.filter((row) => row.id !== id));
      return true;
    });
  }
  /** A bot's sessions go with it. */
  async removeAgent(agent: string): Promise<void> {
    await withPathLock(this.lock(), async () => {
      const rows = await this.load();
      if (rows.some((row) => row.agent === agent)) await this.write(rows.filter((row) => row.agent !== agent));
    });
  }
  private lock() {
    return `${this.path}#threads`;
  }
  private async write(rows: TaskThread[]) {
    await mkdir(dirname(this.path), { recursive: true });
    await writeJsonAtomic(this.path, rows);
    this.rows = rows;
  }
  private async load(): Promise<TaskThread[]> {
    this.rows ??= ((await readJson(this.path, { parse: (value) => value as TaskThread[] })) ?? []).filter(
      (row) => !!row && typeof row.id === "string" && typeof row.agent === "string" && typeof row.title === "string",
    );
    return this.rows;
  }
}
