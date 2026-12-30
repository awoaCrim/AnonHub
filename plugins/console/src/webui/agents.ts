import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { readRoleCard, readRoleCardPicture, roleCardPictureType } from "@yesimbot/character-cards";
import { builtinToolDeclarations } from "@yesimbot/contracts";
import { isBotLook, type BotLook } from "@yesimbot/contracts/bot-looks";
import { WEB_CHAT } from "@yesimbot/contracts/platforms";
import { ROLE_CARD_PICTURE_MAX_BYTES } from "@yesimbot/contracts/role-cards";
import { contentHash, toHttp, writeFileAtomic } from "@yesimbot/foundation";
import {
  AGENT_PERSONA_MAX,
  AGENT_TITLE_MAX,
  MAX_TASK_INSTRUCTION,
  MAX_TEMPERATURE,
  THREAD_TITLE_MAX,
  type CharacterBot,
  type GroupMessage,
  type TaskRecord,
} from "koishi-plugin-yesimbot/kernel";
import { z } from "zod/v4";

import { readAdminLoginBody, type AdminAuth } from "../admin-auth.js";
import { BotGroups, groupFields } from "../bot-groups.js";
import { channelScope } from "../conversation-history.js";
import type { Host } from "../host.js";
import { relayChatUsername } from "../relay-chat-identity.js";
import { type BotGroup, type BotGroupsActivity, type BotSession, type BotsSnapshot, type BotView, type BotWork } from "../shared/agents.js";
import type { ChatMessage, ChatSendResponse, ChatSnapshot } from "../shared/chat.js";
import { readRaw } from "./chat-uploads.js";
import type { installChat } from "./chat.js";
import { groupChannel, groupStorage, installGroupChat } from "./group-chat.js";
import { authorizeOwner } from "./plugins.js";
import { scheduleManager } from "./schedules.js";
import { ChangeSignal, type TopicRegistry } from "./topics.js";

/** `said`: what the account holder writes in a group, as long as a web chat message (the two share the composer). */
const LIMITS = { name: 40, title: AGENT_TITLE_MAX, persona: AGENT_PERSONA_MAX, said: 32_000, tools: 100, tool: 80, model: 512, messages: 200 };

/** A request that carries an AGENTS.md, which has no length limit: only the request itself is bounded. */
const AGENTS_BODY_BYTES = 4 * 1024 * 1024;

/** Every worker has these whatever it is given (Core's `AGENT_BASE_TOOLS`), so they are not offered as a choice. */
const ALWAYS = ["read", "read_tool_output", "task_history", "group_history"];

/** A member's run in a group answers until it speaks there or gets to work in this run. */
export function answering(row: Pick<TaskRecord, "status" | "startedAt" | "saidAt" | "workedAt">): boolean {
  const since = (at: number | undefined) => at !== undefined && row.startedAt !== undefined && at >= row.startedAt;
  return row.status === "queued" || (row.status === "running" && !since(row.saidAt) && !since(row.workedAt));
}

/** Tools a 子 bot can be given: Core's, and each MCP server whole as `<server>-*`. */
function toolChoices(groups: readonly { name: string }[]): string[] {
  const names = builtinToolDeclarations().flatMap((item) =>
    item.capability.executionKind === "communication" ||
    item.capability.executionKind === "computer" ||
    item.capability.workers?.includes("task") === false ||
    ALWAYS.includes(item.name)
      ? []
      : [item.name],
  );
  return [...[...new Set(names)].sort(), ...groups.map((group) => `${group.name}-*`)];
}

/** A task in one line, as its first words put it. */
const titleOf = (row: Pick<TaskRecord, "title" | "instruction">) => row.title ?? row.instruction.split("\n")[0]!.slice(0, 100);

const ASSIGN = z.strictObject({
  name: z.string().min(1).max(LIMITS.name),
  text: z.string().trim().min(1).max(MAX_TASK_INSTRUCTION),
  session: z.uuid().optional(),
  clientId: z.uuid(),
});

const text = (value: unknown, max: number) => typeof value === "string" && value.length <= max;

const CLIENT_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** One line of a group's log as the chat shows it. */
function chatMessage(message: GroupMessage): ChatMessage {
  if (message.id === undefined) throw new Error(`group log line at ${message.at} has no id`);
  const bot = message.from === "agent";
  return {
    id: message.id,
    role: bot ? "bot" : "user",
    // The account holder's word in a bot's task window names the bot only beside the text.
    text: !bot && message.agent ? `@${message.agent} ${message.text}` : message.text,
    at: message.at,
    ...(bot ? { sender: message.agent } : {}),
    ...(bot && message.to ? { to: message.to } : {}),
    ...(bot && message.status && message.status !== "succeeded" ? { outcome: message.status } : {}),
    ...(message.lists ? { lists: message.lists } : {}),
    ...(message.attachments ? { attachments: [...message.attachments] } : {}),
    ...(message.choices ? { choices: [...message.choices] } : {}),
  };
}

/** The request's fields when every one is of its kind; unknown fields are refused. */
function parse(body: Record<string, unknown>) {
  const { name, title, look, duty, persona, tools, computer, workspace, engine, model, temperature, shared, lessons, remove, ...rest } = body;
  if (Object.keys(rest).length || !text(name, LIMITS.name) || !(name as string).trim()) return undefined;
  if (remove !== undefined && remove !== true) return undefined;
  if (title !== undefined && !text(title, LIMITS.title)) return undefined;
  if (look !== undefined && look !== null && !isBotLook(look)) return undefined;
  if (duty !== undefined && (typeof duty !== "string" || !duty.trim())) return undefined;
  if (persona !== undefined && !text(persona, LIMITS.persona)) return undefined;
  if (lessons !== undefined && typeof lessons !== "string") return undefined;
  if (tools !== undefined && (!Array.isArray(tools) || tools.length > LIMITS.tools || tools.some((tool) => !text(tool, LIMITS.tool) || !tool)))
    return undefined;
  if (computer !== undefined && computer !== null && (!text(computer, 80) || !computer)) return undefined;
  if (workspace !== undefined && workspace !== null && (!text(workspace, 500) || !(workspace as string).trim())) return undefined;
  if (engine !== undefined && engine !== "pi" && engine !== "claude" && engine !== "codex" && engine !== "muse") return undefined;
  if (shared !== undefined && typeof shared !== "boolean") return undefined;
  if (model !== undefined && (!text(model, LIMITS.model) || !model)) return undefined;
  if (temperature !== undefined && temperature !== null && !(typeof temperature === "number" && temperature >= 0 && temperature <= MAX_TEMPERATURE))
    return undefined;
  return {
    name: (name as string).trim(),
    remove: remove === true,
    lessons: lessons as string | undefined,
    change: {
      ...(title === undefined ? {} : { title: (title as string).trim() }),
      ...(look === undefined ? {} : { look: look as BotLook | null }),
      ...(duty === undefined ? {} : { duty: duty as string }),
      ...(persona === undefined ? {} : { persona: persona as string }),
      ...(tools === undefined ? {} : { tools: tools as string[] }),
      ...(computer === undefined ? {} : { computer: computer as string | null }),
      ...(workspace === undefined ? {} : { workspace: workspace === null ? null : (workspace as string).trim() }),
      ...(engine === undefined ? {} : { engine: engine as "pi" | "claude" | "codex" | "muse" }),
      ...(model === undefined ? {} : { model: model as string }),
      ...(temperature === undefined ? {} : { temperature: temperature as number | null }),
      ...(shared === undefined ? {} : { shared }),
    },
  };
}

/**
 * The instance's bots: the account holder sees what the main bot set up, and sets up or changes them too.
 * `conversation` is the web chat, which work handed over in a group belongs to.
 */
export function installAgents(ctx: Host, auth: AdminAuth, topics: TopicRegistry, chat: ReturnType<typeof installChat>) {
  const signal = new ChangeSignal();
  const main = installGroupChat(ctx, chat, () => groups);
  let core: Host["yesimbot"] | undefined;
  const runtime = () => {
    if (!core) throw new Error("runtime_not_ready");
    return core;
  };
  const tasks = () => runtime().tasks;
  const avatarPath = (name: string) => join(resolve(ctx.baseDir, "data/console-admin/bot-avatars"), encodeURIComponent(name));
  ctx.inject(["yesimbot"], (scope) => {
    const current = scope.yesimbot;
    core = current;
    const off = [
      current.tasks.subscribe(() => signal.emit()),
      current.instructions.subscribe(() => signal.emit()),
      current.tasks.useGroups({
        get: async (id) => (await groups.list()).find((group) => group.id === id),
        of: async (channel) => (await groups.list()).find((group) => groupStorage(group.id) === channel)?.id,
        origin: main.origin,
        tell: main.tell,
        leave: (name) => groups.leave(name),
      }),
      current.tasks.useAvatars({
        write: async (name, picture) => {
          if (!roleCardPictureType(picture.bytes)) throw new Error("invalid_avatar");
          const path = avatarPath(name);
          await mkdir(dirname(path), { recursive: true });
          await writeFileAtomic(path, picture.bytes);
          signal.emit();
        },
      }),
    ];
    scope.on("yesimbot/model-registry-changed", () => signal.emit());
    scope.on("dispose", () => {
      for (const stop of off) stop();
      if (core === current) core = undefined;
      signal.emit();
    });
    signal.emit();
  });
  /** A 子 bot's picture, kept by the console beside its own data: the bot never sees it. */
  /** A 普通 bot's picture is its card's 参考图. */
  const characterView = async (bot: CharacterBot): Promise<BotView> => {
    const { card } = await readRoleCard(ctx.baseDir, bot.id);
    const model = (await tasks().bot(bot.name))?.model;
    return {
      name: bot.name,
      character: bot.id,
      ...(bot.id === tasks().characters?.main ? { main: true } : {}),
      duty: bot.about,
      persona: bot.soul,
      tools: [],
      ...(model ? { model } : {}),
      ...(card.pictures.reference ? { avatar: card.pictures.reference } : {}),
      instructions: await runtime().instructions.read(bot.id),
      updatedAt: 0,
    };
  };
  const view = async (name: string): Promise<BotView | undefined> => {
    const agent = await tasks().agents.get(name);
    if (!agent) return undefined;
    const { createdAt: _createdAt, tools, conversation, ...shown } = agent;
    const home = conversation ? await channelScope(ctx, conversation).catch(() => undefined) : undefined;
    const picture = await readFile(avatarPath(name)).catch(() => undefined);
    const unknownTools = tasks().unknownTools(agent);
    return {
      ...shown,
      ...(home ? { home } : {}),
      tools: [...tools],
      ...(unknownTools.length ? { unknownTools } : {}),
      ...(picture ? { avatar: contentHash(picture).slice(0, 16) } : {}),
      lessons: await tasks().memory.read(agent.name),
    };
  };
  const groups = new BotGroups(
    resolve(ctx.baseDir, "data/console-admin/bot-groups.json"),
    ctx.clock,
    () => signal.emit(),
    async (id) => {
      await main.forget(id);
      await tasks().groupLog.remove(id);
      // A group's schedules are its own, like what was said in it.
      const manager = scheduleManager(ctx);
      for (const schedule of (await manager?.list()) ?? [])
        if (schedule.groupId === id || schedule.channelId === groupChannel(id)) await manager!.delete(schedule.id, schedule.revision);
    },
    () => tasks().mainName(),
  );
  /** Every bot's sessions and what it is at, by bot name. */
  const activity = async (): Promise<{ sessions: Map<string, BotSession[]>; work: Map<string, BotWork> }> => {
    const [threads, rows] = await Promise.all([tasks().threads.list(), tasks().store.list()]);
    const byBot = new Map<string, BotSession[]>();
    const work = new Map<string, BotWork>();
    const live = (status: string) => status === "running" || status === "queued";
    for (const row of rows) {
      // What a bot only said in a group is no work.
      if (!row.agent || (row.group && row.kind !== "schedule" && !row.workedAt)) continue;
      const shown = work.get(row.agent);
      if (shown && (live(shown.status) === live(row.status) ? shown.updatedAt >= row.updatedAt : live(shown.status))) continue;
      work.set(row.agent, { title: titleOf(row), status: row.status, updatedAt: row.updatedAt });
    }
    for (const thread of threads.sort((a, b) => b.updatedAt - a.updatedAt)) {
      const rounds = rows.filter((row) => row.thread === thread.id).sort((a, b) => a.createdAt - b.createdAt);
      byBot.set(thread.agent, [
        ...(byBot.get(thread.agent) ?? []),
        {
          id: thread.id,
          title: thread.title,
          ...(thread.group ? { group: thread.group } : {}),
          busy: rounds.some((row) => live(row.status)),
          ...(thread.archivedAt ? { archived: true as const } : {}),
          rounds: rounds.map((row) => ({
            id: row.id,
            title: titleOf(row),
            status: row.status,
            updatedAt: row.updatedAt,
          })),
          updatedAt: thread.updatedAt,
        },
      ]);
    }
    return { sessions: byBot, work };
  };
  const snapshot = async (): Promise<BotsSnapshot> => {
    const [items, kept] = await Promise.all([
      Promise.all([
        // One character that cannot be read right now never hides the others.
        ...((await tasks().characters?.list()) ?? []).map((bot) => characterView(bot).catch(() => undefined)),
        ...(await tasks().agents.list()).map((agent) => view(agent.name)),
      ]),
      activity(),
    ]);
    return {
      items: items
        .filter((item) => !!item)
        .map((item) => {
          const sessions = kept.sessions.get(item.name),
            work = kept.work.get(item.name);
          return { ...item, ...(sessions ? { sessions } : {}), ...(work ? { work } : {}) };
        }),
      tools: toolChoices(runtime().agent.toolGroups()),
      models: [...tasks().models()],
      main: await tasks().mainName(),
      groups: (await groups.list()).map((group) => ({ ...group, channel: groupChannel(group.id) })),
      instructions: tasks().characters?.main ? "" : await runtime().instructions.read(),
    };
  };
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
      input = parse((await readAdminLoginBody(http, AGENTS_BODY_BYTES)) as Record<string, unknown>);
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
      if (input.change.look !== undefined) await rm(avatarPath(input.name), { force: true });
      if (input.lessons !== undefined) await tasks().memory.write(input.name, input.lessons);
      signal.emit();
      http.body = await view(input.name);
    } catch (error) {
      const answer = toHttp(error);
      http.status = answer.status === 500 ? 503 : answer.status;
      http.body = { message: answer.status === 500 ? "agents_unavailable" : answer.body.code };
    }
  });
  /** `BotAssignRequest`. */
  ctx.server.post("/yesimbot/api/v1/agents/tasks", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    const cookie = http.get("cookie");
    const session = auth.sessionFromCookie(cookie);
    const body = await readAdminLoginBody(http, 64 * 1024).catch(() => undefined);
    if (!authorizeOwner(http, auth, true)) return;
    const { success, data } = ASSIGN.safeParse(body);
    if (!success) {
      http.status = 400;
      http.body = { message: "invalid_agent_request" };
      return;
    }
    try {
      const context = await chat.context();
      // What the work does in the private chat's name rests on this login.
      chat.authenticate(chat.conversationOf(context)!, () => auth.sessionFromCookie(cookie) === session);
      const { name, text: instruction, session: thread, clientId } = data;
      const { id } = await tasks().assign(await runtime().taskOrigin(context), { agent: name, instruction, session: thread }, clientId);
      http.body = { id };
    } catch (error) {
      const answer = toHttp(error);
      http.status = answer.status === 500 ? 503 : answer.status;
      http.body = { message: answer.status === 500 ? "agents_unavailable" : answer.body.code };
    }
  });
  /** `BotSessionRequest`: renames a bot's session, or archives it or brings it back; nothing is deleted. */
  ctx.server.post("/yesimbot/api/v1/agents/sessions", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    let body: Record<string, unknown>;
    try {
      body = (await readAdminLoginBody(http, 4096)) as Record<string, unknown>;
    } catch {
      body = {};
    }
    if (!authorizeOwner(http, auth, true)) return;
    const { id, title, archived, ...rest } = body ?? {};
    const named = typeof title === "string" && !!title.trim() && [...title.trim()].length <= THREAD_TITLE_MAX;
    if (
      Object.keys(rest).length ||
      typeof id !== "string" ||
      !/^[a-f0-9-]{36}$/.test(id) ||
      (archived !== undefined) === named ||
      (archived !== undefined && typeof archived !== "boolean")
    ) {
      http.status = 400;
      http.body = { message: "invalid_session_request" };
      return;
    }
    try {
      http.body = typeof archived === "boolean" ? await tasks().archiveThread(id, archived) : await tasks().renameThread(id, (title as string).trim());
    } catch (error) {
      const answer = toHttp(error);
      http.status = answer.status === 500 ? 503 : answer.status;
      http.body = { message: answer.status === 500 ? "agents_unavailable" : answer.body.code };
    }
  });
  /** `BotFilesRequest`: a 普通 bot's AGENTS.md, whole, and its default model. */
  ctx.server.post("/yesimbot/api/v1/agents/files", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    let body: Record<string, unknown>;
    try {
      body = (await readAdminLoginBody(http, AGENTS_BODY_BYTES)) as Record<string, unknown>;
    } catch {
      body = {};
    }
    if (!authorizeOwner(http, auth, true)) return;
    const { character, agents, model, ...rest } = body ?? {};
    const known = character === undefined || (await tasks().characters?.list())?.some((bot) => bot.id === character);
    if (
      Object.keys(rest).length ||
      !known ||
      (agents === undefined && model === undefined) ||
      (agents !== undefined && typeof agents !== "string") ||
      (model !== undefined &&
        (character === undefined ||
          !text(model, LIMITS.model) ||
          !tasks()
            .models()
            .includes(model as string)))
    ) {
      http.status = 400;
      http.body = { message: "invalid_agent_request" };
      return;
    }
    try {
      if (model !== undefined) await tasks().setCharacterModel(character as string, model as string);
      if (agents !== undefined) await runtime().instructions.write(agents as string, character as string | undefined);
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
    const { action, id, title, members, foldLong, ...rest } = body ?? {};
    const fields = groupFields(title, members, foldLong);
    let result: BotGroup | boolean | undefined;
    if (!Object.keys(rest).length && fields) {
      if (action === "create" && id === undefined && fields.title && fields.members)
        result = await groups.create({ title: fields.title, members: fields.members, ...(fields.foldLong === undefined ? {} : { foldLong: fields.foldLong }) });
      else if (action === "update" && typeof id === "string") result = await groups.update(id, fields);
      else if (action === "remove" && typeof id === "string") result = await groups.remove(id);
    }
    if (!result) {
      http.status = 400;
      http.body = { message: "invalid_group_request" };
      return;
    }
    http.body = { ok: true, ...(action === "create" ? { id: (result as BotGroup).id } : {}) };
  });
  /** `ChatSendRequest` with the group as its `conversation`: wakes the members named or every one. A repeat says nothing twice. */
  ctx.server.post("/yesimbot/api/v1/agents/groups/messages", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    const cookie = http.get("cookie");
    const session = auth.sessionFromCookie(cookie);
    let body: Record<string, unknown>;
    try {
      body = (await readAdminLoginBody(http, 32 * 1024)) as Record<string, unknown>;
    } catch {
      body = {};
    }
    if (!authorizeOwner(http, auth, true)) return;
    const { conversation: id, text: said, clientId, ...rest } = body ?? {};
    try {
      const words = text(said, LIMITS.said) ? (said as string).trim() : "";
      const valid = !Object.keys(rest).length && !!words && typeof clientId === "string" && CLIENT_ID.test(clientId);
      const group = valid ? (await groups.list()).find((row) => row.id === id) : undefined;
      if (!group) {
        http.status = 400;
        http.body = { message: "invalid_group_request" };
        return;
      }
      const authenticated = () => auth.sessionFromCookie(cookie) === session;
      main.login(group.id, { username: relayChatUsername(http, session!.username), authenticated });
      await tasks().say(group.id, words, clientId as string);
      http.body = { messageId: clientId as string } satisfies ChatSendResponse;
    } catch (error) {
      const answer = toHttp(error);
      http.status = answer.status === 500 ? 503 : answer.status;
      http.body = { message: answer.status === 500 ? "agents_unavailable" : answer.body.code };
    }
  });
  /**
   * Who is answering in each group: a member from when it is woken until it speaks there or gets to work, which the
   * group's tasks show from then on. A schedule's run speaks only when it has something.
   */
  const replying = async () => {
    const speaker = await tasks().mainName();
    const rows = (await tasks().store.list()).filter((row) => row.group && row.kind !== "schedule" && answering(row));
    return (group: string) => [
      ...new Set([...(main.replying(group) ? [speaker] : []), ...rows.flatMap((row) => (row.group === group && row.agent ? [row.agent] : []))]),
    ];
  };
  const unregisterGroups = topics.register({
    name: "groups",
    authorize: (session) => session.role === "owner",
    get: async (): Promise<BotGroupsActivity> => {
      const answering = await replying();
      return Object.fromEntries((await groups.list()).map(({ id }) => [id, { said: tasks().groupLog.revision(id), replying: answering(id) }]));
    },
    subscribe: (listener) => {
      const off = [signal.subscribe(listener), chat.subscribe(listener)];
      return () => off.forEach((stop) => stop());
    },
  });
  ctx.on("dispose", unregisterGroups);
  /** A group as the chat shows a conversation, from Core's log of it. */
  ctx.server.get("/yesimbot/api/v1/agents/groups/messages", async (http) => {
    if (!authorizeOwner(http, auth)) return;
    try {
      const group = (await groups.list()).find((row) => row.id === http.query.id);
      const snapshot = group && {
        conversation: { platform: WEB_CHAT.platform, channel: group.id, session: "", id: group.id },
        messages: (await tasks().groupLog.read(group.id, LIMITS.messages)).map((message) => chatMessage(message)),
        replying: (await replying())(group.id),
      };
      if (!authorizeOwner(http, auth)) return;
      if (!snapshot) {
        http.status = 404;
        http.body = { message: "group_not_found" };
        return;
      }
      http.body = { ...snapshot, typing: snapshot.replying.length > 0 } satisfies ChatSnapshot;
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
  // The raw image is the body. Choosing a character (`look`) takes the picture away again.
  ctx.server.post("/yesimbot/api/v1/agents/avatar", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    const { name } = http.query;
    let bytes: Buffer | undefined;
    try {
      bytes = await readRaw(http, ROLE_CARD_PICTURE_MAX_BYTES);
    } catch {
      bytes = undefined;
    }
    if (!authorizeOwner(http, auth, true)) return;
    try {
      const known = typeof name === "string" && !!(await tasks().agents.get(name));
      if (!known || !bytes || !roleCardPictureType(bytes)) {
        http.status = 400;
        http.body = { message: "invalid_avatar" };
        return;
      }
      const path = avatarPath(name as string);
      await mkdir(dirname(path), { recursive: true });
      await writeFileAtomic(path, bytes);
      signal.emit();
      http.body = await view(name as string);
    } catch {
      http.status = 503;
      http.body = { message: "agents_unavailable" };
    }
  });
  return {
    groups,
    characterSaved: async (id: string) => {
      await core?.tasks.characterSaved(id);
      signal.emit();
    },
    characterRemoved: async (id: string, name: string) => {
      await core?.tasks.characterRemoved(id, name);
      signal.emit();
    },
  };
}
