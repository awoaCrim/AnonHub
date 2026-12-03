/**
 * A bot as the console shows it: what the main bot or the account holder configured, and what it learned. With
 * `character` it is a 普通 bot, edited through the role card routes; without, a 子 bot.
 */
export interface BotView {
  name: string;
  /** A 普通 bot's character ID. */
  character?: string;
  /** The 普通 bot the conversations speak as. */
  main?: true;
  /** A 普通 bot's AGENTS.md. */
  instructions?: string;
  /** What a 子 bot is responsible for; who a 普通 bot is, in one line. */
  duty: string;
  /** Its persona and tone. */
  persona: string;
  /** Names of the tools a 子 bot may use. */
  tools: string[];
  /** The device it works on; absent: no computer. */
  computer?: string;
  /** Its picture's version, when it has one: `subBotAvatarUrl` builds the address. */
  avatar?: string;
  /** What its tasks learned, which it rewrites itself. */
  lessons: string;
  updatedAt: number;
}

/** The `agents` topic. */
export interface BotsSnapshot {
  /** The 普通 bots, then the 子 bots. */
  items: BotView[];
  /** Tool names a 子 bot can be given. */
  tools: string[];
  groups: BotGroup[];
  /** AGENTS.md of a main bot without a character. */
  instructions: string;
}

/** A group the account holder put bots into: they follow the bots' work there and hand a member work by naming it with `@`. */
export interface BotGroup {
  id: string;
  title: string;
  /** Names of its bots; one that was removed since is still named here. */
  members: string[];
  createdAt: number;
}

/** `POST /yesimbot/api/v1/agents/groups`. */
export type BotGroupRequest =
  | { action: "create"; title: string; members: string[] }
  | { action: "update"; id: string; title?: string; members?: string[] }
  | { action: "remove"; id: string };

/** One line of a group: the main bot or the account holder handing a member work, or the member's report. */
export interface BotGroupMessage {
  at: number;
  agent: string;
  from: "main" | "owner" | "agent";
  text: string;
  /** With a report: the commands and file writes the task ran, shown as a file. */
  changes?: string;
  taskId: string;
  /** The task's status with a report. */
  status?: string;
}

/** `GET /yesimbot/api/v1/agents/groups/messages?id=`: the newest messages, oldest first. */
export interface BotGroupMessages {
  messages: BotGroupMessage[];
}

/**
 * `POST /yesimbot/api/v1/agents/groups/messages`: the account holder's word in a group. Each member named with `@`
 * gets it as work; a group of one needs no name. `mention_required` when nobody is named.
 */
export interface BotGroupSay {
  id: string;
  text: string;
}

/** `POST /yesimbot/api/v1/agents`: sets up a 子 bot or changes the named fields; `remove` deletes it with its lessons. */
export type SubBotRequest =
  | { name: string; duty?: string; persona?: string; tools?: string[]; computer?: string | null; lessons?: string }
  | { name: string; remove: true };

/** `POST /yesimbot/api/v1/agents/files`: a 普通 bot's files; without `character`, the main bot's. */
export interface BotFilesRequest {
  character?: string;
  /** Its AGENTS.md. */
  agents?: string;
  /** Its MEMORY.md. */
  lessons?: string;
}

/** Where a bot's picture is read (same-origin, owner only); `POST` there with the raw image sets a 子 bot's, `remove=1` removes it. */
export function subBotAvatarUrl(bot: Pick<BotView, "name" | "avatar">): string | undefined {
  return bot.avatar ? `/yesimbot/api/v1/agents/avatar?name=${encodeURIComponent(bot.name)}&v=${bot.avatar}` : undefined;
}
