import type { BotLook } from "@yesimbot/contracts/bot-looks";

/**
 * A bot as the console shows it: what the main bot or the account holder configured, and what it learned. With
 * `character` it is a 普通 bot, edited through the role card routes; without, a 子 bot.
 */
export interface BotView {
  name: string;
  /** A 子 bot's post in a few words, shown before its name. */
  title?: string;
  /** The character a 子 bot is drawn as; absent: it wears its CLI's mark. A picture (`avatar`) goes before both. */
  look?: BotLook;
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
  /** Those of them that name no tool there is now. */
  unknownTools?: string[];
  /** The device it works on; absent: no computer. */
  computer?: string;
  /** The directory it works in on its computer. */
  workspace?: string;
  /** What a 子 bot's work runs on, set when it is made: absent, pi; or that CLI on its computer. */
  engine?: "claude" | "codex" | "muse";
  /** Whether every conversation of the instance may hand it work. */
  shared?: true;
  /** The model its work runs on (`BotsSnapshot.models`); absent: the first of those. */
  model?: string;
  /** Its work's temperature, 0 to 2; absent: as its model is set. */
  temperature?: number;
  /** Its picture's version, when it has one: `subBotAvatarUrl` builds the address. */
  avatar?: string;
  /** What a 子 bot's tasks learned, which it rewrites itself. A 普通 bot keeps it in its AGENTS.md. */
  lessons?: string;
  /** Its sessions, newest first. */
  sessions?: BotSession[];
  /** What it is at, or did last. */
  work?: BotWork;
  /** The conversation a 子 bot belongs to; absent: the account holder's. */
  home?: { type: "channel" | "guild" | "direct"; platform: string; channelId: string; guildId?: string; userId?: string; selfId?: string };
  updatedAt: number;
}

/** One piece of a bot's work: the one under way, else the latest. */
export interface BotWork {
  title: string;
  status: string;
  updatedAt: number;
}

/** One of a bot's sessions: a piece of work the main bot hands it round after round. */
export interface BotSession {
  id: string;
  title: string;
  /** The group it was opened in, by ID. */
  group?: string;
  /** Whether a round runs or waits to run now. */
  busy: boolean;
  /** Put away: listed apart, kept whole. */
  archived?: true;
  /** Its rounds, in the order they were handed over. */
  rounds: { id: string; title: string; status: string; updatedAt: number }[];
  updatedAt: number;
}

/** `POST /yesimbot/api/v1/agents/sessions`: renames a session, or archives it or brings it back. */
export type BotSessionRequest = { id: string; title: string } | { id: string; archived: boolean };

/** The `agents` topic. */
export interface BotsSnapshot {
  /** The 普通 bots, then the 子 bots. */
  items: BotView[];
  /** Tool names a 子 bot can be given. */
  tools: string[];
  /** The models a bot's work may run on, the default one first. */
  models: string[];
  /** The main bot's name, which is in every group. */
  main: string;
  /** With the channel of the main bot's conversation in each, which its schedules made there carry. */
  groups: (BotGroup & { channel: string })[];
  /** AGENTS.md of a main bot without a character. */
  instructions: string;
}

/** A group of bots, where the account holder and they talk. */
export interface BotGroup {
  id: string;
  title: string;
  /** Names of its bots, the main one first; one that was removed since is still named here. */
  members: string[];
  createdAt: number;
  /** Long messages show their start until opened; on unless turned off. */
  foldLong?: boolean;
}

/** `POST /yesimbot/api/v1/agents/groups`. */
export type BotGroupRequest =
  | { action: "create"; title: string; members: string[]; foldLong?: boolean }
  | { action: "update"; id: string; title?: string; members?: string[]; foldLong?: boolean }
  | { action: "remove"; id: string };

/** The `groups` topic, by group ID: `said` changes with each message there, `replying` are the members answering now. */
export type BotGroupsActivity = Record<string, { said: number; replying: string[] }>;

/** `POST /yesimbot/api/v1/agents`: sets up a 子 bot or changes the named fields; `remove` deletes it with its lessons. */
export type SubBotRequest =
  | {
      name: string;
      /** Empty takes it away. */
      title?: string;
      /** Takes the place of its picture; `null`: a bot that runs on a CLI wears its mark again. */
      look?: BotLook | null;
      duty?: string;
      persona?: string;
      tools?: string[];
      computer?: string | null;
      workspace?: string | null;
      /** Only for a new one. */
      engine?: "pi" | "claude" | "codex" | "muse";
      model?: string;
      /** `null`: as its model is set. */
      temperature?: number | null;
      shared?: boolean;
      lessons?: string;
    }
  | { name: string; remove: true };

/** `POST /yesimbot/api/v1/agents/files`: a 普通 bot's files; without `character`, the main bot's. */
export interface BotFilesRequest {
  character?: string;
  /** Its AGENTS.md, whole: the conventions and the 经验 section. */
  agents?: string;
  /** Its default model; only with `character`. */
  model?: string;
}

/** `POST /yesimbot/api/v1/agents/tasks`: hands a bot work itself; the result goes to the main bot of the open private chat. */
export interface BotAssignRequest {
  name: string;
  text: string;
  /** One of its sessions to carry on; absent: a new one. */
  session?: string;
  /** A UUID: the same one sent again is the same work. */
  clientId: string;
}

/** Where a bot's picture is read (same-origin, owner only); `POST` there with the raw image sets a 子 bot's. */
export function subBotAvatarUrl(bot: Pick<BotView, "name" | "avatar">): string | undefined {
  return bot.avatar ? `/yesimbot/api/v1/agents/avatar?name=${encodeURIComponent(bot.name)}&v=${bot.avatar}` : undefined;
}
