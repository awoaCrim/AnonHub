/** A 子 bot as the console shows it: what the main bot or the account holder configured, and what it learned. */
export interface SubBot {
  name: string;
  duty: string;
  /** Its persona and tone. */
  persona: string;
  /** Names of the tools it may use. */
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
export interface SubBotsSnapshot {
  items: SubBot[];
  /** Tool names a 子 bot can be given. */
  tools: string[];
  groups: BotGroup[];
  /** The main bot's AGENTS.md. */
  instructions: string;
}

/** A group the account holder put 子 bot into, to follow their work together. It is read only: nobody speaks in it. */
export interface BotGroup {
  id: string;
  title: string;
  /** Names of its 子 bot; one that was removed since is still named here. */
  members: string[];
  createdAt: number;
}

/** `POST /yesimbot/api/v1/agents/groups`. */
export type BotGroupRequest =
  | { action: "create"; title: string; members: string[] }
  | { action: "update"; id: string; title?: string; members?: string[] }
  | { action: "remove"; id: string };

/** One line of a group: the main bot handing a member work, or the member's report. */
export interface BotGroupMessage {
  at: number;
  agent: string;
  from: "main" | "agent";
  text: string;
  taskId: string;
  /** The task's status with a report. */
  status?: string;
}

/** `GET /yesimbot/api/v1/agents/groups/messages?id=`: the newest messages, oldest first. */
export interface BotGroupMessages {
  messages: BotGroupMessage[];
}

/** `POST /yesimbot/api/v1/agents`: sets up a 子 bot or changes the named fields; `remove` deletes it with its lessons. */
export type SubBotRequest =
  | { name: string; duty?: string; persona?: string; tools?: string[]; computer?: string | null; lessons?: string }
  | { name: string; remove: true };

/** Where a 子 bot's picture is read (same-origin, owner only); `POST` there with the raw image sets it, `remove=1` removes it. */
export function subBotAvatarUrl(bot: Pick<SubBot, "name" | "avatar">): string | undefined {
  return bot.avatar ? `/yesimbot/api/v1/agents/avatar?name=${encodeURIComponent(bot.name)}&v=${bot.avatar}` : undefined;
}
