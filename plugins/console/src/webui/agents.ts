import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { readRoleCard, readRoleCardPicture, roleCardPictureType } from "@yesimbot/character-cards";
import { builtinToolDeclarations } from "@yesimbot/contracts";
import { ROLE_CARD_PICTURE_MAX_BYTES } from "@yesimbot/contracts/role-cards";
import { contentHash, newId, readJson, toHttp, withPathLock, writeFileAtomic, writeJsonAtomic } from "@yesimbot/foundation";
import type { ChannelContext, CharacterBot } from "koishi-plugin-yesimbot/kernel";

import { readAdminLoginBody, type AdminAuth } from "../admin-auth.js";
import type { Host } from "../host.js";
import type { BotGroup, BotGroupMessages, BotsSnapshot, BotView } from "../shared/agents.js";
import { readRaw } from "./chat-uploads.js";
import { authorizeOwner } from "./plugins.js";
import { ChangeSignal, type TopicRegistry } from "./topics.js";

const LIMITS = { name: 40, duty: 500, text: 4000, instructions: 8000, tools: 100, tool: 80, groups: 50, members: 20, messages: 200 };

/** Every worker has these whatever it is given (Core's `AGENT_BASE_TOOLS`), so they are not offered as a choice. */
const ALWAYS = ["read", "read_tool_output"];

/** Tools a 子 bot can be given: everything declared except talking in a conversation and managing tasks. */
function toolChoices(): string[] {
  const names = builtinToolDeclarations().flatMap((item) =>
    item.capability.executionKind === "communication" || ALWAYS.includes(item.name) ? [] : [item.name],
  );
  return [...new Set(names)].sort();
}

const text = (value: unknown, max: number) => typeof value === "string" && value.length <= max;

/** The request's fields when every one is of its kind; unknown fields are refused. */
function parse(body: Record<string, unknown>) {
  const { name, duty, persona, tools, computer, lessons, remove, ...rest } = body;
  if (Object.keys(rest).length || !text(name, LIMITS.name) || !(name as string).trim()) return undefined;
  if (remove !== undefined && remove !== true) return undefined;
  if (duty !== undefined && (!text(duty, LIMITS.duty) || !(duty as string).trim())) return undefined;
  if (persona !== undefined && !text(persona, LIMITS.text)) return undefined;
  if (lessons !== undefined && !text(lessons, LIMITS.text)) return undefined;
  if (tools !== undefined && (!Array.isArray(tools) || !tools.length || tools.length > LIMITS.tools || tools.some((tool) => !text(tool, LIMITS.tool) || !tool)))
    return undefined;
  if (computer !== undefined && computer !== null && (!text(computer, 80) || !computer)) return undefined;
  return {
    name: (name as string).trim(),
    remove: remove === true,
    lessons: lessons as string | undefined,
    change: {
      ...(duty === undefined ? {} : { duty: duty as string }),
      ...(persona === undefined ? {} : { persona: persona as string }),
      ...(tools === undefined ? {} : { tools: tools as string[] }),
      ...(computer === undefined ? {} : { computer: computer as string | null }),
    },
  };
}

/** A group's title and members when they are of their kind. */
function groupFields(title: unknown, members: unknown): { title?: string; members?: string[] } | undefined {
  if (title !== undefined && (!text(title, LIMITS.name) || !(title as string).trim())) return undefined;
  if (members !== undefined && (!Array.isArray(members) || members.length > LIMITS.members || members.some((name) => !text(name, LIMITS.name) || !name)))
    return undefined;
  return {
    ...(title === undefined ? {} : { title: (title as string).trim() }),
    ...(members === undefined ? {} : { members: [...new Set(members as string[])] }),
  };
}

/** The account holder's groups of 子 bot, in the console's own data: small, read and rewritten whole. */
class BotGroups {
  constructor(private readonly path: string) {}
  async list(): Promise<BotGroup[]> {
    const rows = (await readJson(this.path, { parse: (value) => value as BotGroup[] })) ?? [];
    return rows.filter((row) => !!row && typeof row.id === "string" && typeof row.title === "string" && Array.isArray(row.members));
  }
  /** Rewrites the groups; `change` returns the new list, or `undefined` to refuse. */
  change(change: (rows: BotGroup[]) => BotGroup[] | undefined): Promise<boolean> {
    return withPathLock(`${this.path}#groups`, async () => {
      const next = change(await this.list());
      if (next) {
        await mkdir(dirname(this.path), { recursive: true });
        await writeJsonAtomic(this.path, next);
      }
      return !!next;
    });
  }
}

/**
 * Whom a word said in a group is for: the members it names with `@`, or its only member. The names leave the text.
 * A longer name is looked for first, so one that starts with another's is not taken for it.
 */
export function groupMentions(text: string, members: readonly string[]): { to: string[]; text: string } {
  const to: string[] = [];
  let rest = text;
  for (const name of [...members].sort((left, right) => right.length - left.length)) {
    if (!rest.includes(`@${name}`)) continue;
    to.push(name);
    rest = rest.split(`@${name}`).join(" ");
  }
  return { to: to.length || members.length !== 1 ? to : [...members], text: rest.trim() };
}

/**
 * The instance's bots: the account holder sees what the main bot set up, and sets up or changes them too.
 * `conversation` is the web chat, which work handed over in a group belongs to.
 */
export function installAgents(ctx: Host, auth: AdminAuth, topics: TopicRegistry, conversation: () => Promise<ChannelContext>) {
  const signal = new ChangeSignal();
  let core: Host["yesimbot"] | undefined;
  const runtime = () => {
    if (!core) throw new Error("runtime_not_ready");
    return core;
  };
  const tasks = () => runtime().tasks;
  ctx.inject(["yesimbot"], (scope) => {
    const current = scope.yesimbot;
    core = current;
    const off = [current.tasks.subscribe(() => signal.emit()), current.instructions.subscribe(() => signal.emit())];
    scope.on("dispose", () => {
      for (const stop of off) stop();
      if (core === current) core = undefined;
      signal.emit();
    });
    signal.emit();
  });
  /** A 子 bot's picture, kept by the console beside its own data: the bot never sees it. */
  const avatarPath = (name: string) => join(resolve(ctx.baseDir, "data/console-admin/bot-avatars"), encodeURIComponent(name));
  /** A 普通 bot's picture is its card's 参考图. */
  const characterView = async (bot: CharacterBot): Promise<BotView> => {
    const { card } = await readRoleCard(ctx.baseDir, bot.id);
    return {
      name: bot.name,
      character: bot.id,
      ...(bot.id === tasks().characters?.main ? { main: true } : {}),
      duty: bot.about,
      persona: bot.soul,
      tools: [],
      ...(card.pictures.reference ? { avatar: card.pictures.reference } : {}),
      instructions: await runtime().instructions.read(bot.id),
      lessons: await tasks().memory.read({ name: bot.name, character: bot.id }),
      updatedAt: 0,
    };
  };
  const view = async (name: string): Promise<BotView | undefined> => {
    const agent = await tasks().agents.get(name);
    if (!agent) return undefined;
    const { sessions: _sessions, createdAt: _createdAt, tools, ...shown } = agent;
    const picture = await readFile(avatarPath(name)).catch(() => undefined);
    return { ...shown, tools: [...tools], ...(picture ? { avatar: contentHash(picture).slice(0, 16) } : {}), lessons: await tasks().memory.read(agent) };
  };
  const groups = new BotGroups(resolve(ctx.baseDir, "data/console-admin/bot-groups.json"));
  const snapshot = async (): Promise<BotsSnapshot> => ({
    items: (
      await Promise.all([
        // One character that cannot be read right now never hides the others.
        ...((await tasks().characters?.list()) ?? []).map((bot) => characterView(bot).catch(() => undefined)),
        ...(await tasks().agents.list()).map((agent) => view(agent.name)),
      ])
    ).filter((item) => !!item),
    tools: toolChoices(),
    groups: await groups.list(),
    instructions: tasks().characters?.main ? "" : await runtime().instructions.read(),
  });
  const unregister = topics.register({
    name: "agents",
    authorize: (session) => session.role === "owner",
    get: snapshot,
    subscribe: (listener) => signal.subscribe(listener),
  });
  ctx.on("dispose", unregister);
  ctx.server.post("/yesimbot/api/v1/agents", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    let input: ReturnType<typeof parse>;
    try {
      input = parse((await readAdminLoginBody(http, 64 * 1024)) as Record<string, unknown>);
    } catch {
      input = undefined;
    }
    if (!authorizeOwner(http, auth, true)) return;
    if (!input) {
      http.status = 400;
      http.body = { message: "invalid_agent_request" };
      return;
    }
    try {
      if (input.remove) {
        await tasks().removeAgent(input.name);
        await rm(avatarPath(input.name), { force: true });
        http.body = { removed: true };
        return;
      }
      if (Object.keys(input.change).length || !(await tasks().agents.get(input.name))) await tasks().saveAgent(input.name, input.change);
      if (input.lessons !== undefined) await tasks().memory.write({ name: input.name }, input.lessons);
      signal.emit();
      http.body = await view(input.name);
    } catch (error) {
      const answer = toHttp(error);
      http.status = answer.status === 500 ? 503 : answer.status;
      http.body = { message: answer.status === 500 ? "agents_unavailable" : answer.body.code };
    }
  });
  /** `BotFilesRequest`: a 普通 bot's AGENTS.md or MEMORY.md, whole. */
  ctx.server.post("/yesimbot/api/v1/agents/files", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    let body: Record<string, unknown>;
    try {
      body = (await readAdminLoginBody(http, 64 * 1024)) as Record<string, unknown>;
    } catch {
      body = {};
    }
    if (!authorizeOwner(http, auth, true)) return;
    const { character, agents, lessons, ...rest } = body ?? {};
    const known = character === undefined || (await tasks().characters?.list())?.some((bot) => bot.id === character);
    if (
      Object.keys(rest).length ||
      !known ||
      (agents === undefined && lessons === undefined) ||
      (agents !== undefined && !text(agents, LIMITS.instructions)) ||
      (lessons !== undefined && (character === undefined || !text(lessons, LIMITS.text)))
    ) {
      http.status = 400;
      http.body = { message: "invalid_agent_request" };
      return;
    }
    try {
      // MEMORY.md first: writing the main bot's AGENTS.md is what makes its next message read both.
      if (lessons !== undefined) await tasks().memory.write({ name: "", character: character as string }, lessons as string);
      await runtime().instructions.write(
        (agents as string | undefined) ?? (await runtime().instructions.read(character as string)),
        character as string | undefined,
      );
      signal.emit();
      http.body = { ok: true };
    } catch {
      http.status = 503;
      http.body = { message: "agents_unavailable" };
    }
  });
  ctx.server.post("/yesimbot/api/v1/agents/groups", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    let body: Record<string, unknown>;
    try {
      body = (await readAdminLoginBody(http, 16 * 1024)) as Record<string, unknown>;
    } catch {
      body = {};
    }
    if (!authorizeOwner(http, auth, true)) return;
    const { action, id, title, members, ...rest } = body ?? {};
    const fields = groupFields(title, members);
    const known = typeof id === "string" && /^[a-f0-9-]{36}$/.test(id);
    const valid =
      !Object.keys(rest).length &&
      !!fields &&
      (action === "create" ? id === undefined && !!fields.title && !!fields.members : (action === "update" || action === "remove") && known);
    let changed = false;
    const created = newId();
    if (valid)
      changed = await groups.change((rows) => {
        if (action === "create")
          return rows.length >= LIMITS.groups
            ? undefined
            : [...rows, { id: created, title: fields.title!, members: fields.members!, createdAt: ctx.clock.now() }];
        if (!rows.some((row) => row.id === id)) return undefined;
        return action === "remove" ? rows.filter((row) => row.id !== id) : rows.map((row) => (row.id === id ? { ...row, ...fields } : row));
      });
    if (!changed) {
      http.status = 400;
      http.body = { message: "invalid_group_request" };
      return;
    }
    signal.emit();
    http.body = { ok: true, ...(action === "create" ? { id: created } : {}) };
  });
  /** `BotGroupSay`: the account holder speaks in a group; each member named gets the words as its work (user, 2026-12-03). */
  ctx.server.post("/yesimbot/api/v1/agents/groups/messages", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    let body: Record<string, unknown>;
    try {
      body = (await readAdminLoginBody(http, 32 * 1024)) as Record<string, unknown>;
    } catch {
      body = {};
    }
    if (!authorizeOwner(http, auth, true)) return;
    const { id, text: said, ...rest } = body ?? {};
    try {
      const group = Object.keys(rest).length || !text(said, LIMITS.text) ? undefined : (await groups.list()).find((row) => row.id === id);
      const origin = group ? await runtime().taskOrigin(await conversation()) : undefined;
      // A member removed since is still named in its group; it gets no work.
      const bots = origin ? new Set((await tasks().bots(origin.channel)).map((bot) => bot.name)) : undefined;
      const word = group
        ? groupMentions(
            said as string,
            group.members.filter((name) => bots!.has(name)),
          )
        : undefined;
      if (!origin || !word?.text || !word.to.length) {
        http.status = 400;
        http.body = { message: !group ? "invalid_group_request" : word?.text ? "mention_required" : "text_required" };
        return;
      }
      const key = newId();
      for (const name of word.to) await tasks().assign(name, word.text, origin, `group:${key}:${name}`);
      http.body = { ok: true };
    } catch (error) {
      const answer = toHttp(error);
      http.status = answer.status === 500 ? 503 : answer.status;
      http.body = { message: answer.status === 500 ? "agents_unavailable" : answer.body.code };
    }
  });
  /** A group's messages: what the main bot or the account holder handed its members and what they reported, from Core's log of each. */
  ctx.server.get("/yesimbot/api/v1/agents/groups/messages", async (http) => {
    if (!authorizeOwner(http, auth)) return;
    try {
      const group = (await groups.list()).find((row) => row.id === http.query.id);
      const messages = group ? await tasks().exchanges.read(group.members, LIMITS.messages) : undefined;
      if (!authorizeOwner(http, auth)) return;
      if (!messages) {
        http.status = 404;
        http.body = { message: "group_not_found" };
        return;
      }
      http.body = { messages } satisfies BotGroupMessages;
    } catch {
      http.status = 503;
      http.body = { message: "agents_unavailable" };
    }
  });
  ctx.server.get("/yesimbot/api/v1/agents/avatar", async (http) => {
    if (!authorizeOwner(http, auth)) return;
    const name = http.query.name;
    const character =
      typeof name === "string" && name
        ? (
            await tasks()
              .bot(name)
              .catch(() => undefined)
          )?.character
        : undefined;
    const bytes = character
      ? (
          await readRoleCard(ctx.baseDir, character).then(
            (stored) => readRoleCardPicture(stored, "reference"),
            () => undefined,
          )
        )?.bytes
      : typeof name === "string" && name
        ? await readFile(avatarPath(name)).catch(() => undefined)
        : undefined;
    const mediaType = bytes && roleCardPictureType(bytes);
    if (!authorizeOwner(http, auth)) return;
    if (!bytes || !mediaType) {
      http.status = 404;
      http.body = { message: "avatar_not_found" };
      return;
    }
    // The address carries the picture's version, so a copy can be kept.
    http.set("Cache-Control", "private, max-age=86400");
    http.set("X-Content-Type-Options", "nosniff");
    http.type = mediaType;
    http.body = Buffer.from(bytes);
  });
  // The raw image is the body; `remove=1` with an empty body removes the picture.
  ctx.server.post("/yesimbot/api/v1/agents/avatar", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    const { name, remove } = http.query;
    let bytes: Buffer | undefined;
    try {
      bytes = await readRaw(http, ROLE_CARD_PICTURE_MAX_BYTES);
    } catch {
      bytes = undefined;
    }
    if (!authorizeOwner(http, auth, true)) return;
    try {
      const known = typeof name === "string" && !!(await tasks().agents.get(name));
      if (!known || !bytes || (remove === "1" ? bytes.length > 0 : !roleCardPictureType(bytes))) {
        http.status = 400;
        http.body = { message: "invalid_avatar" };
        return;
      }
      const path = avatarPath(name as string);
      if (remove === "1") await rm(path, { force: true });
      else {
        await mkdir(dirname(path), { recursive: true });
        await writeFileAtomic(path, bytes);
      }
      signal.emit();
      http.body = await view(name as string);
    } catch {
      http.status = 503;
      http.body = { message: "agents_unavailable" };
    }
  });
  return {
    characterSaved: async (id: string) => {
      await core?.tasks.characterSaved(id);
      signal.emit();
    },
  };
}
