import { appendFile, mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { readJson, systemClock, withPathLock, writeFileAtomic, writeJsonAtomic, type Clock } from "@yesimbot/foundation";

import { splitChanges } from "./changes.js";

/** What one 子 bot learned, rewritten whole by a worker in its report; longer rewrites are refused. */
export const AGENT_MEMORY_MAX = 4000;

/** How long a 子 bot's persona may be. */
export const AGENT_PERSONA_MAX = 4000;

/** 子 bot one instance may have; past it the main bot hands work to one it already has. */
export const MAX_AGENTS = 20;

/**
 * A 子 bot of this instance (user, 2026-12-02): the main bot, or the account holder, gives it a name, what it is
 * responsible for, a persona, the tools it may use and the computer it works on. Every conversation delegates to the
 * same ones; in each conversation its latest task is its session there, which more work for it resumes while it is idle.
 */
export interface TaskAgent {
  readonly name: string;
  readonly duty: string;
  /** Its persona and tone (its SOUL.md); may be empty. */
  readonly persona: string;
  /** Names of the tools it may use, a part of what its kind of task offers. */
  readonly tools: readonly string[];
  /** The device it works on; absent: it uses no computer. */
  readonly computer?: string;
  /** Per conversation (`TaskRecord.channel`), its latest task there: the session the next piece of work resumes. */
  readonly sessions: Readonly<Record<string, string>>;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** A 普通 bot's character ID (`CharacterBots`); absent on a 子 bot. */
  readonly character?: string;
}

/**
 * A 普通 bot (user, 2026-12-02): a character of its own, with everything the main bot has, so any of them can be made
 * the main bot. Its folder holds its card (SOUL.md), AGENTS.md and MEMORY.md. Unlike a 子 bot it has no tool list: in
 * the background it has every tool its kind of task offers, and the conversation's computer.
 */
export interface CharacterBot {
  readonly id: string;
  readonly name: string;
  /** One line on who it is, for choosing whom to hand work to. */
  readonly about: string;
  /** Its SOUL.md. */
  readonly soul: string;
}

/** The module that keeps the characters (roleplay) hands them to Core's tasks. */
export interface CharacterBots {
  /** The character the conversations speak as: the main bot. Undefined: the built-in persona. */
  readonly main?: string;
  list(): Promise<CharacterBot[]>;
  /** Makes a character from a SOUL.md; it does not become the main bot. */
  create(name: string, soul: string): Promise<CharacterBot>;
  /** Rewrites a character's SOUL.md. */
  write(id: string, soul: string): Promise<void>;
  /** A character's files changed elsewhere: the main bot's take effect with its next message. */
  saved(id: string): Promise<void>;
  folder(id: string): string;
}

/** What a save changes; `computer: null` takes its computer away. */
export interface TaskAgentChange {
  duty?: string;
  persona?: string;
  tools?: readonly string[];
  computer?: string | null;
}

/** The instance's 子 bot, in `tasks/agents.json`; small, so it is read once and rewritten whole. */
export class AgentRegistry {
  private rows?: TaskAgent[];
  constructor(
    private readonly path: string,
    private readonly clock: Clock = systemClock(),
  ) {}
  async list(): Promise<TaskAgent[]> {
    return [...(await this.load())];
  }
  async get(name: string): Promise<TaskAgent | undefined> {
    return (await this.load()).find((row) => row.name === name);
  }
  /** Sets up a 子 bot or changes it; returns it as stored. */
  save(name: string, change: TaskAgentChange): Promise<TaskAgent> {
    return this.change(name, (current) => {
      const computer = change.computer === undefined ? current?.computer : (change.computer ?? undefined);
      return {
        name,
        duty: change.duty ?? current?.duty ?? "",
        persona: change.persona ?? current?.persona ?? "",
        tools: [...new Set(change.tools ?? current?.tools ?? [])],
        ...(computer ? { computer } : {}),
        sessions: current?.sessions ?? {},
      };
    }) as Promise<TaskAgent>;
  }
  /** Records `taskId` as its session in a conversation; nothing when it is gone meanwhile. */
  session(name: string, channel: string, taskId: string): Promise<TaskAgent | undefined> {
    return this.change(name, (current) => current && { ...current, sessions: { ...current.sessions, [channel]: taskId } });
  }
  async remove(name: string): Promise<boolean> {
    return withPathLock(`${this.path}#agents`, async () => {
      const rows = await this.load();
      if (!rows.some((row) => row.name === name)) return false;
      await this.write(rows.filter((row) => row.name !== name));
      return true;
    });
  }
  private change(name: string, next: (current?: TaskAgent) => Omit<TaskAgent, "createdAt" | "updatedAt"> | undefined): Promise<TaskAgent | undefined> {
    return withPathLock(`${this.path}#agents`, async () => {
      const rows = await this.load();
      const current = rows.find((row) => row.name === name);
      const changed = next(current);
      if (!changed) return undefined;
      const now = this.clock.now();
      const row: TaskAgent = { ...changed, createdAt: current?.createdAt ?? now, updatedAt: now };
      await this.write(current ? rows.map((item) => (item === current ? row : item)) : [...rows, row]);
      return row;
    });
  }
  private async write(rows: TaskAgent[]) {
    await mkdir(dirname(this.path), { recursive: true });
    await writeJsonAtomic(this.path, rows);
    this.rows = rows;
  }
  private async load(): Promise<TaskAgent[]> {
    this.rows ??= ((await readJson(this.path, { parse: (value) => value as TaskAgent[] })) ?? []).filter(
      (row) => !!row && typeof row.name === "string" && typeof row.duty === "string" && Array.isArray(row.tools) && !!row.sessions,
    );
    return this.rows;
  }
}

/** Whose lessons: a 子 bot by name, a 普通 bot by its character. */
export type LessonsOwner = Pick<TaskAgent, "name" | "character">;

/**
 * What each bot learned (its MEMORY.md): a 子 bot's is one Markdown file per name under the tasks directory, a 普通 bot's
 * is in its character's folder.
 */
export class AgentMemory {
  constructor(
    private readonly directory: string,
    private readonly folder: (character: string) => string = () => directory,
  ) {}
  async read(agent: LessonsOwner): Promise<string> {
    try {
      return (await readFile(this.path(agent), "utf8")).trim();
    } catch {
      return "";
    }
  }
  /**
   * Replaces the lessons with `text`. When another task of the same 子 bot rewrote them after this one read `seen`,
   * both are kept: the next task reads the two and rewrites them as one. Without `seen` the text simply replaces them.
   */
  async write(agent: LessonsOwner, text: string, seen?: string): Promise<void> {
    const path = this.path(agent);
    // Its own key: writeFileAtomic locks the file's path itself.
    await withPathLock(`${path}#lessons`, async () => {
      await mkdir(dirname(path), { recursive: true });
      const current = await this.read(agent);
      await writeFileAtomic(path, seen === undefined || current === seen ? `${text.trim()}\n` : `${current}\n\n${text.trim()}\n`);
    });
  }
  async remove(agent: LessonsOwner): Promise<void> {
    await rm(this.path(agent), { force: true });
  }
  private path({ name, character }: LessonsOwner) {
    return character ? join(this.folder(character), "MEMORY.md") : join(this.directory, `${encodeURIComponent(name)}.md`);
  }
}

/** One line of the exchange between the main bot and a 子 bot: work handed over, or what came back. */
export interface AgentExchange {
  readonly at: number;
  readonly agent: string;
  /** `main`: the main bot (or a schedule) handing work over; `owner`: the account holder, in a group; `agent`: the bot's report. */
  readonly from: "main" | "owner" | "agent";
  readonly text: string;
  /** What the task changed, listed by the runtime beside the bot's own words; read from the end of the logged text. */
  readonly changes?: string;
  readonly taskId: string;
  /** The task's status with a report. */
  readonly status?: string;
}

/** How much of a log's end one read takes. */
const EXCHANGE_READ_BYTES = 512 * 1024;
/** A logged text's length without its list of changes; the task record keeps the whole. */
const EXCHANGE_TEXT_MAX = 4000;

/**
 * What the main bot handed each 子 bot and what it reported, one JSONL file per name beside its lessons (user,
 * 2026-12-02: the console shows their collaboration, read only). A resumed task keeps one record, so the record alone
 * cannot tell the exchanges apart; this log can. Appended only; a read takes its end.
 */
export class AgentLog {
  constructor(
    private readonly directory: string,
    private readonly clock: Clock = systemClock(),
  ) {}
  /** `at` is when it happened, when that is earlier than now (a report is logged just after its result was stored). */
  async append(agent: string, entry: Pick<AgentExchange, "from" | "text" | "taskId" | "status"> & { at?: number }): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const { text, changes } = entry.from === "agent" ? splitChanges(entry.text) : { text: entry.text };
    const logged = `${text.slice(0, EXCHANGE_TEXT_MAX)}${changes ? `\n${changes}` : ""}`;
    const line: AgentExchange = { agent, ...entry, at: entry.at ?? this.clock.now(), text: logged };
    await appendFile(this.path(agent), `${JSON.stringify(line)}\n`);
  }
  /** The newest `limit` exchanges of these 子 bot together, oldest first. */
  async read(agents: readonly string[], limit: number): Promise<AgentExchange[]> {
    const rows = (await Promise.all([...new Set(agents)].map((agent) => this.tail(agent)))).flat();
    return rows.sort((left, right) => left.at - right.at).slice(-limit);
  }
  async remove(agent: string): Promise<void> {
    await rm(this.path(agent), { force: true });
  }
  private async tail(agent: string): Promise<AgentExchange[]> {
    const handle = await open(this.path(agent), "r").catch(() => undefined);
    if (!handle) return [];
    try {
      const { size } = await handle.stat();
      const start = Math.max(0, size - EXCHANGE_READ_BYTES);
      const buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      // A read from the middle starts inside a line, which is dropped.
      const lines = buffer
        .toString("utf8")
        .split("\n")
        .slice(start ? 1 : 0);
      return lines.flatMap((line) => {
        try {
          const row = JSON.parse(line) as AgentExchange;
          return typeof row?.at === "number" && typeof row.text === "string" && row.agent === agent
            ? [row.from === "agent" ? { ...row, ...splitChanges(row.text) } : row]
            : [];
        } catch {
          return [];
        }
      });
    } finally {
      await handle.close();
    }
  }
  private path(agent: string) {
    return join(this.directory, `${encodeURIComponent(agent)}.log.jsonl`);
  }
}
