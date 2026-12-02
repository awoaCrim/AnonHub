import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { readJson, systemClock, withPathLock, writeFileAtomic, writeJsonAtomic, type Clock } from "@yesimbot/foundation";

/** What one 职能 learned, rewritten whole by a worker in its report; longer rewrites are refused. */
export const AGENT_MEMORY_MAX = 4000;

/** 职能 one conversation may have; past it the bot hands work to one it already has. */
export const MAX_AGENTS_PER_CONVERSATION = 20;

/**
 * A 职能 the main conversation set up for itself (user, 2026-12-01): a name, what
 * it is responsible for, and the task that is its session. Work for it resumes that session while it is idle.
 */
export interface TaskAgent {
  readonly channel: string;
  readonly name: string;
  readonly duty: string;
  /** Its latest task: the session the next piece of work resumes. */
  readonly taskId?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** The 职能 of every conversation, in `tasks/agents.json`; small, so it is read once and rewritten whole. */
export class AgentRegistry {
  private rows?: TaskAgent[];
  constructor(
    private readonly path: string,
    private readonly clock: Clock = systemClock(),
  ) {}
  async list(channel: string): Promise<TaskAgent[]> {
    return (await this.load()).filter((row) => row.channel === channel);
  }
  async get(channel: string, name: string): Promise<TaskAgent | undefined> {
    return (await this.load()).find((row) => row.channel === channel && row.name === name);
  }
  /** Sets up a 职能, or changes its duty or session; returns it as stored. */
  async save(channel: string, name: string, change: { duty?: string; taskId?: string }): Promise<TaskAgent> {
    return withPathLock(`${this.path}#agents`, async () => {
      const rows = await this.load();
      const index = rows.findIndex((row) => row.channel === channel && row.name === name);
      const now = this.clock.now();
      const current = index < 0 ? undefined : rows[index]!;
      const taskId = change.taskId ?? current?.taskId;
      const next: TaskAgent = {
        channel,
        name,
        duty: change.duty ?? current?.duty ?? "",
        ...(taskId ? { taskId } : {}),
        createdAt: current?.createdAt ?? now,
        updatedAt: now,
      };
      const written = index < 0 ? [...rows, next] : rows.map((row, at) => (at === index ? next : row));
      await mkdir(dirname(this.path), { recursive: true });
      await writeJsonAtomic(this.path, written);
      this.rows = written;
      return next;
    });
  }
  private async load(): Promise<TaskAgent[]> {
    this.rows ??= ((await readJson(this.path, { parse: (value) => value as TaskAgent[] })) ?? []).filter(
      (row) => !!row && typeof row.channel === "string" && typeof row.name === "string" && typeof row.duty === "string",
    );
    return this.rows;
  }
}

/** Each 职能's lessons, one Markdown file per conversation and name under the tasks directory. */
export class AgentMemory {
  constructor(private readonly directory: string) {}
  async read(channel: string, name: string): Promise<string> {
    try {
      return (await readFile(this.path(channel, name), "utf8")).trim();
    } catch {
      return "";
    }
  }
  /**
   * Replaces the lessons with `text`. When another task of the same 职能 rewrote them after this one read `seen`, both
   * are kept: the next task reads the two and rewrites them as one.
   */
  async write(channel: string, name: string, text: string, seen: string): Promise<void> {
    const path = this.path(channel, name);
    // Its own key: writeFileAtomic locks the file's path itself.
    await withPathLock(`${path}#lessons`, async () => {
      await mkdir(join(this.directory, encodeURIComponent(channel)), { recursive: true });
      const current = await this.read(channel, name);
      await writeFileAtomic(path, current === seen ? `${text.trim()}\n` : `${current}\n\n${text.trim()}\n`);
    });
  }
  private path(channel: string, name: string) {
    return join(this.directory, encodeURIComponent(channel), `${encodeURIComponent(name)}.md`);
  }
}
