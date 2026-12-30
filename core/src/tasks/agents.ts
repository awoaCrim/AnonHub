import { appendFile, mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { CodingCli } from "@yesimbot/coding-cli";
import { nextBotLook, type BotLook } from "@yesimbot/contracts/bot-looks";
import type { RoleCardPictureType } from "@yesimbot/contracts/role-cards";
import { AppError, newId, readJson, systemClock, withPathLock, writeFileAtomic, writeJsonAtomic, type Clock } from "@yesimbot/foundation";

import { mergeLessons } from "../agents/instructions.js";
import { splitLists, type ResultList } from "./changes.js";

/** How long a 子 bot's persona may be. */
export const AGENT_PERSONA_MAX = 16000;

/** How long a 子 bot's 岗位 may be: a few words. */
export const AGENT_TITLE_MAX = 20;

/** 子 bot one instance may have; past it the main bot hands work to one it already has. */
export const MAX_AGENTS = 20;

/**
 * A 子 bot of this instance (user, 2026-12-02), one per piece of work rather than per kind of operation (user,
 * 2026-12-17): the main bot, or the account holder, gives it a name, the work it is responsible for, a persona, the tools it may use and the computer it works on. Every conversation delegates to the
 * same ones; in each conversation its latest task is its session there, which more work for it resumes while it is idle.
 */
/** What runs a 子 bot's work: pi (Core's own), or a coding CLI on its computer. */
export type AgentEngine = "pi" | CodingCli;

export interface TaskAgent {
  readonly name: string;
  /** Its post in a few words (服务器运维), as the console shows it beside a name that is a code; absent: the name says it. */
  readonly title?: string;
  /** The character it is drawn as, given when it is made; absent: a Claude Code / Codex bot, which wears that CLI's mark. */
  readonly look?: BotLook;
  readonly duty: string;
  /** Its persona and tone (its SOUL.md); may be empty. */
  readonly persona: string;
  /** Names of the tools it may use; empty: every tool a task has. The computer tools come with `computer`. */
  readonly tools: readonly string[];
  /** The device it works on; absent: it uses no computer. */
  readonly computer?: string;
  /**
   * What runs its work (user, 2026-12-17), set when it is made and never changed: absent, Core's own engine (pi) with
   * the instance's models and tools; `claude` or `codex`, that CLI in its workspace on its computer.
   */
  readonly engine?: CodingCli;
  /** The directory it works in on its computer; a Claude Code / Codex bot's project. */
  readonly workspace?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** A 普通 bot's character ID (`CharacterBots`); absent on a 子 bot. */
  readonly character?: string;
  /** The model its work runs on, one of the instance's bot models; absent, or no longer one of them: the first of those. */
  readonly model?: string;
  /** How freely its work is written, 0 to 2; absent: as its model is set. A coding CLI has its own. */
  readonly temperature?: number;
  /**
   * The conversation it belongs to (storage key), the one that made it; absent: the account holder's. Only that
   * conversation and the account holder's own chats see it and hand it work (user, 2026-12-21), unless it is `shared`.
   */
  readonly conversation?: string;
  /**
   * Every conversation of the instance may hand it work (user, 2026-12-25), each in sessions of its own; only the account
   * holder sets it, and only they and the conversation it belongs to change the bot.
   */
  readonly shared?: true;
}

/**
 * A 普通 bot (user, 2026-12-02): a character of its own, with everything the main bot has, so any of them can be made
 * the main bot. Its folder holds its card (SOUL.md) and AGENTS.md, whose 经验 section its tasks keep. Unlike a 子 bot it has no tool list: in
 * the background it has every tool a task has, and the conversation's computer.
 */
export interface CharacterBot {
  readonly id: string;
  readonly name: string;
  /** One line on who it is, for choosing whom to hand work to. */
  readonly about: string;
  /** Its SOUL.md. */
  readonly soul: string;
}

/** A bot's avatar: PNG, JPEG or WebP within `ROLE_CARD_PICTURE_MAX_BYTES`. */
export interface BotPicture {
  readonly bytes: Uint8Array;
  readonly mediaType: RoleCardPictureType;
}

/** The module that keeps the 子 bots' avatars (the console) hands them to Core's tasks. */
export interface AgentAvatars {
  write(name: string, picture: BotPicture): Promise<void>;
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
  /** Deletes a character with its folder; never the main bot. */
  remove(id: string): Promise<void>;
  /** Sets a character's reference picture, which is also its avatar. */
  picture(id: string, picture: BotPicture): Promise<void>;
  /** A character's files changed elsewhere: the main bot's take effect with its next message. */
  saved(id: string): Promise<void>;
  folder(id: string): string;
}

/** What a save changes; `null` takes a computer or workspace away, an empty `title` the post; a `null` `look` is given anew. `engine` only takes on a new bot. */
export interface TaskAgentChange {
  title?: string;
  look?: BotLook | null;
  duty?: string;
  persona?: string;
  tools?: readonly string[];
  computer?: string | null;
  workspace?: string | null;
  engine?: AgentEngine;
  model?: string;
  /** `null`: as its model is set. */
  temperature?: number | null;
  /** The conversation it belongs to, set when it is made and never changed. */
  conversation?: string;
  shared?: boolean;
}

/**
 * Whether a bot's tool selection gives it a tool: every tool when it names none, else a name it lists, or one under a
 * group it lists as `<prefix>*` (an MCP server's `poe2brain-*`, user 2026-12-20: a server is given whole, with the
 * tools it adds later).
 */
export function toolSelected(selection: readonly string[], name: string): boolean {
  return !selection.length || selection.some((item) => item === name || (item.endsWith("*") && name.startsWith(item.slice(0, -1))));
}

/** The tools there are: every declared one, and the tool groups (MCP servers) with theirs. */
export interface ToolCatalog {
  readonly names: readonly string[];
  readonly groups: readonly { readonly name: string; readonly tools: readonly string[]; readonly offline?: true }[];
}

/**
 * The items of a bot's tool selection that name no tool there is (user, 2026-12-20: a renamed MCP tool left a bot
 * without it unnoticed). An item under a group that is offline now is not counted: its tools are unknown, not gone.
 */
export function staleTools(selection: readonly string[], catalog: ToolCatalog): string[] {
  const names = [...catalog.names, ...catalog.groups.flatMap((group) => group.tools)];
  return selection.filter(
    (item) => !names.some((name) => toolSelected([item], name)) && !catalog.groups.some((group) => group.offline && item.startsWith(`${group.name}-`)),
  );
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
    return this.change(name, (current, others) => {
      const computer = change.computer === undefined ? current?.computer : (change.computer ?? undefined);
      const workspace = change.workspace === undefined ? current?.workspace : (change.workspace ?? undefined);
      const engine = current ? current.engine : change.engine === "pi" ? undefined : change.engine;
      const model = change.model ?? current?.model;
      const temperature = change.temperature === undefined ? current?.temperature : (change.temperature ?? undefined);
      const conversation = current ? current.conversation : change.conversation;
      const shared = change.shared ?? current?.shared;
      const title = change.title ?? current?.title;
      const look =
        (change.look === undefined ? current?.look : change.look) ??
        (engine === "claude" || engine === "codex" ? undefined : nextBotLook(others.flatMap((row) => row.look ?? [])));
      return {
        name,
        ...(title ? { title } : {}),
        ...(look ? { look } : {}),
        duty: change.duty ?? current?.duty ?? "",
        persona: change.persona ?? current?.persona ?? "",
        tools: [...new Set(change.tools ?? current?.tools ?? [])],
        ...(computer ? { computer } : {}),
        ...(workspace ? { workspace } : {}),
        ...(engine ? { engine } : {}),
        ...(model ? { model } : {}),
        ...(temperature === undefined ? {} : { temperature }),
        ...(conversation ? { conversation } : {}),
        ...(shared ? { shared: true as const } : {}),
      };
    }) as Promise<TaskAgent>;
  }
  async remove(name: string): Promise<boolean> {
    return withPathLock(`${this.path}#agents`, async () => {
      const rows = await this.load();
      if (!rows.some((row) => row.name === name)) return false;
      await this.write(rows.filter((row) => row.name !== name));
      return true;
    });
  }
  private change(
    name: string,
    next: (current: TaskAgent | undefined, others: TaskAgent[]) => Omit<TaskAgent, "createdAt" | "updatedAt"> | undefined,
  ): Promise<TaskAgent | undefined> {
    return withPathLock(`${this.path}#agents`, async () => {
      const rows = await this.load();
      const current = rows.find((row) => row.name === name);
      const changed = next(
        current,
        rows.filter((row) => row !== current),
      );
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
      (row) => !!row && typeof row.name === "string" && typeof row.duty === "string" && Array.isArray(row.tools),
    );
    return this.rows;
  }
}

/**
 * What each 子 bot learned: one Markdown file per name under the tasks directory. A 普通 bot and the main bot keep theirs
 * in the 经验 section of their AGENTS.md (`Instructions`).
 */
export class AgentMemory {
  constructor(private readonly directory: string) {}
  async read(name: string): Promise<string> {
    try {
      return (await readFile(this.path(name), "utf8")).trim();
    } catch {
      return "";
    }
  }
  /**
   * Replaces the lessons with `text`, a task's rewrite of the lessons it read as `seen`; another task of the same 子 bot
   * that rewrote them in between keeps its changes (`mergeLessons`). Without `seen` the text simply replaces them.
   */
  async write(name: string, text: string, seen?: string): Promise<void> {
    const path = this.path(name);
    // Its own key: writeFileAtomic locks the file's path itself.
    await withPathLock(`${path}#lessons`, async () => {
      await mkdir(dirname(path), { recursive: true });
      const current = await this.read(name);
      await writeFileAtomic(path, `${seen === undefined ? text.trim() : mergeLessons(current, seen, text)}\n`);
    });
  }
  async remove(name: string): Promise<void> {
    await rm(this.path(name), { force: true });
  }
  private path(name: string) {
    return join(this.directory, `${encodeURIComponent(name)}.md`);
  }
}

/** One line of a group: what the account holder or a member said there. */
export interface GroupMessage {
  readonly id: string;
  readonly at: number;
  /** The member that spoke; with the account holder's word, the one it was said to in its task's window, else empty. */
  readonly agent: string;
  readonly from: "owner" | "agent";
  /** Said privately to this member: only it, the main bot and the account holder see it. */
  readonly to?: string;
  readonly text: string;
  /** What the runtime listed beside the bot's own words (what the task changed, its last calls); read from the logged text. */
  readonly lists?: readonly ResultList[];
  /** Files the main bot sent with it, and the replies it offers, as the console shows them. */
  readonly attachments?: readonly { readonly kind: "image" | "file"; readonly name: string; readonly url?: string }[];
  readonly choices?: readonly string[];
  /** The task a member spoke from. */
  readonly taskId?: string;
  /** The task's status with a report. */
  readonly status?: string;
}

/** How much of a log's end one read takes. */
const GROUP_READ_BYTES = 512 * 1024;

/**
 * What was said in each group of the console, one JSONL file per group. Work the main bot hands a bot is between the
 * two and is in no group. A resumed task keeps one record, so the record alone cannot tell what was said when; this log
 * can. Appended only; a read takes its end.
 */
export class GroupLog {
  constructor(
    private readonly directory: string,
    private readonly clock: Clock = systemClock(),
    /** Something was said in a group. */
    private readonly changed: () => void = () => {},
  ) {}
  private readonly revisions = new Map<string, number>();
  /** Counts what was said in a group since Core started, for whoever follows it. */
  revision(group: string): number {
    return this.revisions.get(group) ?? 0;
  }
  /**
   * `at` is when it happened, when that is earlier than now (a report is logged just after its result was stored).
   * Returns the message as a read gives it.
   */
  async append(
    group: string,
    entry: Pick<GroupMessage, "agent" | "from" | "to" | "text" | "attachments" | "choices" | "taskId" | "status"> & { id?: string; at?: number },
  ): Promise<GroupMessage> {
    await mkdir(this.directory, { recursive: true });
    const { text, lists = [] } = entry.from === "agent" ? splitLists(entry.text) : { text: entry.text };
    const message: GroupMessage = { ...entry, id: entry.id ?? newId(), at: entry.at ?? this.clock.now(), text };
    const logged = [message.text, ...lists.map((list) => list.text)].join("\n");
    await appendFile(this.path(group), `${JSON.stringify({ ...message, text: logged })}\n`);
    this.revisions.set(group, this.revision(group) + 1);
    this.changed();
    return lists.length ? { ...message, lists } : message;
  }
  /** The newest `limit` messages of a group (all within the read window by default), oldest first. */
  async read(group: string, limit = Number.POSITIVE_INFINITY): Promise<GroupMessage[]> {
    const handle = await open(this.path(group), "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!handle) return [];
    try {
      const { size } = await handle.stat();
      const start = Math.max(0, size - GROUP_READ_BYTES);
      const buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      // A read from the middle starts inside a line, which is dropped.
      const lines = buffer
        .toString("utf8")
        .split("\n")
        .slice(start ? 1 : 0);
      const rows = lines
        .filter((line) => line.trim())
        .map((line) => {
          const row = JSON.parse(line) as GroupMessage;
          if (typeof row?.id !== "string" || typeof row.at !== "number" || typeof row.text !== "string")
            throw new AppError("data_invalid", { effect: "none", detail: `group ${group}: a line has no id, at or text` });
          return row.from === "agent" ? { ...row, ...splitLists(row.text) } : row;
        });
      return rows.sort((left, right) => left.at - right.at).slice(-limit);
    } finally {
      await handle.close();
    }
  }
  async remove(group: string): Promise<void> {
    await rm(this.path(group), { force: true });
  }
  private path(group: string) {
    return join(this.directory, `${encodeURIComponent(group)}.jsonl`);
  }
}
