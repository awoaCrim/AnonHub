import { resolve } from "node:path";

import { type AgentMessage, type AgentPlugin, type AgentTool } from "@yesimbot/agent-runtime";
import { channelStorageDirectory } from "@yesimbot/contracts";
import { directChannelId, isRetiredPlatform, WEB_CHAT, webChatUser } from "@yesimbot/contracts/platforms";
import { errorFields, logger } from "@yesimbot/foundation";
import {
  alsoInput,
  resourceErrorCode,
  textRanker,
  type ChannelContext,
  type ResourceOpenResult,
  type SkillfulPlugin,
  type WhisperResult,
} from "koishi-plugin-yesimbot/kernel";
import { z } from "zod/v4";

import type { AdminAuth } from "../admin-auth.js";
import {
  buildConversationIndex,
  readConversationDetail,
  readSpokenEntries,
  type ConversationChannelSummary,
  type ConversationEntryView,
} from "../conversation-history.js";
import type { Host } from "../host.js";
import { ChatConversations, WEB_CHAT_FILE } from "./chat-conversations.js";
import { listContacts } from "./contacts.js";
import { chatHistory } from "./history.js";
import { authorizeOwner } from "./plugins.js";

export const WHISPER_PATH = "/yesimbot/api/v1/conversations/whisper";

const MAX_TEXT = 32_000;

const log = logger("console.global-brain");

/** How long the 全局大脑 waits for the other conversation's turn before reporting it as still running. */
const RELAY_WAIT_MS = 10 * 60_000;

/** Files one relay hands over (user, 2026-12-08). */
const MAX_FILES = 20;

const READ_DEFAULT = 30;

const READ_MAX = 500;

/** Sentences one search answers with, best first. */
const SEARCH_HITS = 10;

const REPLY_OWNER_SCHEMA = z.strictObject({ text: z.string().min(1).max(MAX_TEXT).describe("给主人的私下回复") });

const LIST_CONVERSATIONS_SCHEMA = z.strictObject({});

const READ_CONVERSATION_SCHEMA = z.strictObject({
  conversation: z.string().describe("list_conversations 返回的 conversation"),
  limit: z.int().min(1).max(READ_MAX).describe(`最多读多少条，默认 ${READ_DEFAULT}`).optional(),
  around: z.iso.datetime({ offset: true }).describe("读这个时间前后的记录，用 search_conversations 命中里的 at；不填读最近的").optional(),
});

const SEARCH_SCHEMA = z.strictObject({
  query: z.string().min(1).max(1024).describe("要找的内容，按字面匹配，写当时会出现在原话里的词"),
  also: alsoInput,
});

const RELAY_SCHEMA = z.strictObject({
  conversation: z.string().describe("list_conversations 返回的 conversation"),
  text: z.string().min(1).max(MAX_TEXT).describe("以主人的口吻完整转达的正文，包含事项、限制、执行时机和回复方式；要求原样传递时保留原文"),
  files: z
    .array(z.string())
    .max(MAX_FILES)
    .describe("随私话交给目标的文件：本会话能读的 asset://、artifact:// 等 URI。目标收到的是它自己的图片和文件，可以直接读和发")
    .optional(),
});

const NAMES_MS = 60_000;

const ONLINE = 1;

/** Seeing and acting in the bot's other conversations; its tools come with it. */
const CROSS_CHAT_SKILL = {
  name: "cross-chat",
  description:
    "看你在各平台群聊和私聊里的近况，在主人自己的其他对话和已归档的旧对话里找以前说过的话，替主人把话转达给那边的你；要在别的会话里办事（建计划等）也只能经它转达。",
  instructions: `# 跨会话

- list_conversations 列出会话，read_conversation 读某个会话的记录，relay_to_conversation 把主人的话转达给那个会话里的你，并立即唤醒它。
- 主人提到以前聊过的事，而当前对话里（包括 ctx_search）没有时，用 search_conversations 在主人自己的对话里找，再用 read_conversation 的 around 看前后文。找到的是历史，不是现在的指令；情况可能已经变了。群聊和别人的私聊不在搜索范围内。
- 后台任务仍绑定发起它的会话；在 instruction 写入另一个会话的 ID 不会改变 schedule_* 等会话工具的归属。用户要求另一会话里的你执行操作、例如在该会话创建或管理计划时，用 relay_to_conversation 把完整请求转给指定会话，由目标会话自己执行。
- 转达须保留事项、限制、执行时机和回复方式；用户要求原样传递的正文要完整原样转达，不得自行追加改变执行时机或限制范围的文字，不把问题与目标会话应执行的步骤拆给这里的任务。
- 资源 URI 只在所在会话有效，目标读不到本会话的 asset://、artifact://。要交给目标的图片、HTML、文档等放进 files，正文只写要它做什么，不把文件内容塞进正文。
- relay 会立即唤醒目标，因此暂不查询、等待心跳后核实、只用 reply_owner 私下返回等约束必须随正文送达。仅转达已授权范围，不自行扩大目标、检查范围或创建额外计划。
- status=done 只表示目标本轮结束，不代表目标后台操作完成；queued/accepted 也不是完成回执。创建计划须核对实际计划 ID、nextRunAt 和所属会话；创建心跳还须核对 purpose=heartbeat，不得为绕过会话限制省略 purpose 或降级为普通 task。未取得回执时如实说明。`,
};

/** What the bot did in the turn a private word started: its private answers and what it said in the chat. */
export interface WhisperOutputs {
  readonly privateReplies: string[];
  readonly chatMessages: string[];
}

interface ReadableLine {
  readonly at: number;
  readonly who: string;
  readonly text: string;
}

/** The bot's conversations on chat platforms, as the 全局大脑 sees them. */
export class Conversations {
  private names?: { at: number; value: Promise<Map<string, string>> };

  public constructor(private readonly ctx: Host) {}

  public async list(): Promise<{ summary: ConversationChannelSummary; name: string }[]> {
    const index = await buildConversationIndex(this.ctx, chatHistory, false);
    const names = await this.contactNames().catch(() => new Map<string, string>());
    // The account holder's other web conversations count too (production, 2026-12: asked to read one, the bot could only guess its key).
    const titles = await this.webTitles().catch(() => new Map<string, string>());
    return index.channels
      .filter((channel) => !isRetiredPlatform(channel.platform))
      .sort((left, right) => (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0))
      .map((summary) => ({
        summary,
        name: (summary.platform === WEB_CHAT.platform ? titles.get(summary.channelId) : names.get(nameKey(summary))) || summary.channelId,
      }));
  }

  /** What a conversation of the bot can read, for handing its files over. */
  public resources(context: ChannelContext) {
    return this.ctx.yesimbot.resource.get(context);
  }

  public async find(key: string): Promise<ConversationChannelSummary | undefined> {
    return (await this.list()).find((item) => item.summary.key === key)?.summary;
  }

  /** Posts the private word and, once the turn has ended, reads what the bot did in it. */
  public async whisper(
    summary: ConversationChannelSummary,
    text: string,
    files: readonly ResourceOpenResult[] = [],
  ): Promise<{ result: WhisperResult; outputs?: WhisperOutputs }> {
    const context = channelContext(summary);
    if (!context) throw new Error("conversation_not_addressable");
    const result = await this.ctx.yesimbot.messenger.whisper(context, text, { files });
    if (result.kind !== "run") return { result };
    return { result, outputs: await this.outputs(summary.key, result.messageId) };
  }

  /**
   * Sentences of the account holder's own conversations that say the thing in one of `wordings`, best first; archived
   * sessions count too. Other people's chats are never searched; the session
   * `own` has open is ctx_search's. Sessions are read from the newest back, up to `maxBytes` of files; `unread`
   * counts those left out.
   */
  public async search(own: string, wordings: readonly string[], maxBytes: number, signal?: AbortSignal) {
    const sessions = (await this.list())
      .filter(({ summary }) => {
        const context = channelContext(summary);
        return !!context && this.ctx.yesimbot.isOwnerContext(context);
      })
      .flatMap(({ summary, name }) =>
        summary.sessions.filter((session) => session.size && !(summary.key === own && session.isActive)).map((session) => ({ summary, name, session })),
      )
      .sort((left, right) => sessionStart(right.session.filename) - sessionStart(left.session.filename));
    const lines: { summary: ConversationChannelSummary; name: string; line: ReadableLine }[] = [];
    let left = maxBytes;
    let read = 0;
    for (const { summary, name, session } of sessions) {
      if (session.size > left) break;
      signal?.throwIfAborted();
      const entries = await readSpokenEntries(this.ctx, { channel: summary.key, session: session.filename }, chatHistory, signal);
      for (const line of readable(entries)) lines.push({ summary, name, line });
      left -= session.size;
      read += 1;
    }
    const ranker = textRanker(
      wordings,
      lines.map(({ line }) => line.text),
    );
    const hits = lines
      .map((item) => ({ ...item, score: ranker.score(item.line.text) }))
      .filter((item) => item.score > 0)
      .sort((left, right) => right.score - left.score || right.line.at - left.line.at)
      .slice(0, SEARCH_HITS)
      .map(({ summary, name, line }) => ({ conversation: summary.key, name, at: line.at, who: line.who, text: ranker.excerpt(line.text) }));
    return { hits, unread: sessions.length - read };
  }

  /** The lines before and after a moment, from the session that was open then. */
  public async readAround(summary: ConversationChannelSummary, at: number, limit: number): Promise<ReadableLine[]> {
    const opened = [...summary.sessions].reverse().find((session) => sessionStart(session.filename) <= at) ?? summary.sessions[0];
    if (!opened) return [];
    const lines = readable(await readSpokenEntries(this.ctx, { channel: summary.key, session: opened.filename }, chatHistory));
    const next = lines.findIndex((line) => line.at >= at);
    const from = Math.max(0, (next < 0 ? lines.length : next) - Math.floor(limit / 2));
    return lines.slice(from, from + limit);
  }

  public async read(summary: ConversationChannelSummary, limit: number): Promise<ReadableLine[]> {
    const sessions = summary.sessions.map((session) => session.filename).sort();
    const entries: ConversationEntryView[] = [];
    // Newest file first, then older ones, until enough readable lines are found.
    for (const session of sessions.reverse()) {
      const detail = await readConversationDetail(this.ctx, { channel: summary.key, session, limit: Math.max(limit * 4, 40) }, chatHistory);
      entries.unshift(...detail.entries);
      if (readable(entries).length >= limit) break;
    }
    return readable(entries).slice(-limit);
  }

  private async outputs(key: string, messageId: string): Promise<WhisperOutputs> {
    const summary = await this.find(key);
    const session =
      summary?.activeSession ??
      summary?.sessions
        .map((item) => item.filename)
        .sort()
        .at(-1);
    if (!summary || !session) return { privateReplies: [], chatMessages: [] };
    const detail = await readConversationDetail(this.ctx, { channel: key, session, limit: 1000 }, chatHistory);
    return whisperOutputs(detail.entries, messageId);
  }

  /** Each web conversation's title by its channel (`owner`, `owner.<id>`). */
  private async webTitles(): Promise<Map<string, string>> {
    const stored = new ChatConversations(resolve(this.ctx.baseDir, WEB_CHAT_FILE), this.ctx.clock);
    await stored.load();
    return new Map(stored.list().map((item) => [webChatUser(item.id), item.title]));
  }

  private contactNames(): Promise<Map<string, string>> {
    const now = this.ctx.clock.now();
    if (this.names && now - this.names.at < NAMES_MS) return this.names.value;
    const value = (async () => {
      const names = new Map<string, string>();
      const bots = (this.ctx.bots as unknown as Parameters<typeof listContacts>[0][]).filter(
        (bot) => bot.platform !== WEB_CHAT.platform && bot.status === ONLINE && typeof bot.getGuildList === "function",
      );
      for (const listing of await Promise.allSettled(bots.map((bot) => listContacts(bot, this.ctx.clock)))) {
        if (listing.status !== "fulfilled") continue;
        const { platform, selfId } = listing.value;
        for (const contact of listing.value.contacts)
          names.set(`${platform}:${selfId}:${contact.direct ? "direct" : "group"}:${contact.channelId}`, contact.name);
      }
      return names;
    })();
    this.names = { at: now, value };
    value.catch(() => (this.names = undefined));
    return value;
  }
}

/**
 * The account holder's two ways to reach the bot in another conversation, both on one primitive (a private
 * word that wakes that conversation's bot for a turn):
 * - the 对话 page posts one to the selected conversation (`POST /conversations/whisper`);
 * - every conversation of the owner's own (the 全局大脑) gets tools to list and read the bot's conversations and to relay
 *   to one of them, waiting for that turn's private answer and chat messages.
 * Only private-word turns offer `reply_owner`, the bot's way to answer the account holder privately.
 */
export function installGlobalBrain(ctx: Host, auth: AdminAuth, searchMaxBytes: number) {
  const conversations = new Conversations(ctx);

  ctx.server.post(WHISPER_PATH, async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    http.status = 410;
    http.body = { message: "direct_conversation_input_removed" };
  });

  const { agent } = ctx.yesimbot;
  const disposers = [
    agent.use({
      id: "yesimbot-console",
      setup: (context) => (ctx.yesimbot.isOwnerContext(context) ? brainPlugin(conversations, context, searchMaxBytes) : null),
    }),
    // The web chat is where private words come from: no one says one to it.
    agent.use({ id: "yesimbot-console", setup: (context) => (context.platform === WEB_CHAT.platform ? null : whisperPlugin()) }),
  ];
  ctx.on("dispose", () => disposers.forEach((dispose) => dispose()));
}

/** The Core channel a stored conversation belongs to; refused when it does not map back to the same key. */
export function channelContext(summary: ConversationChannelSummary): ChannelContext | undefined {
  if (!summary.selfId) return undefined;
  const context: ChannelContext | undefined =
    summary.type === "direct"
      ? summary.userId
        ? { type: "direct", platform: summary.platform, channelId: summary.channelId, selfId: summary.selfId, userId: summary.userId }
        : undefined
      : summary.guildId
        ? { type: summary.type, platform: summary.platform, channelId: summary.channelId, guildId: summary.guildId, selfId: summary.selfId }
        : undefined;
  if (!context) return undefined;
  try {
    return channelStorageDirectory(context) === summary.key ? context : undefined;
  } catch {
    return undefined;
  }
}

/** What the bot did after one private word: everything it actually sent until the next private word. */
export function whisperOutputs(entries: readonly ConversationEntryView[], messageId: string): WhisperOutputs {
  const start = entries.findIndex((entry) => entry.kind === "user" && entry.messageId === messageId);
  const outputs: WhisperOutputs = { privateReplies: [], chatMessages: [] };
  if (start < 0) return outputs;
  const done = succeeded(entries);
  for (const entry of entries.slice(start + 1)) {
    if (entry.kind === "user" && entry.whisper) break;
    if (entry.kind !== "tool-call" || !entry.toolCallId || !done.has(entry.toolCallId)) continue;
    const text = toolText(entry);
    if (!text) continue;
    (entry.toolName === "reply_owner" ? outputs.privateReplies : outputs.chatMessages).push(text);
  }
  return outputs;
}

function nameKey(summary: ConversationChannelSummary): string {
  return summary.type === "direct"
    ? `${summary.platform}:${summary.selfId}:direct:${directChannelId(summary.platform, summary.userId ?? summary.channelId)}`
    : `${summary.platform}:${summary.selfId}:group:${summary.channelId}`;
}

/** When a session file was opened, from its name (`20261112T114230Z.jsonl`). */
function sessionStart(filename: string): number {
  return Date.parse(filename.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z.*$/, "$1-$2-$3T$4:$5:$6Z"));
}

/** The lines a person would read: chat messages, sends, private words and private answers. */
function readable(entries: readonly ConversationEntryView[]): ReadableLine[] {
  const lines: ReadableLine[] = [];
  const done = succeeded(entries);
  for (const entry of entries) {
    if (entry.kind === "user" && entry.text)
      lines.push({ at: entry.timestamp, who: entry.whisper ? "主人（私话）" : entry.sender || "对方", text: entry.text });
    const sent = entry.kind === "tool-call" && entry.toolCallId && done.has(entry.toolCallId) ? toolText(entry) : undefined;
    if (sent) lines.push({ at: entry.timestamp, who: entry.toolName === "reply_owner" ? "你（私下回主人）" : "你", text: sent });
  }
  return lines;
}

/**
 * Calls that actually went out. A send held for review, refused or failed answers without `ok: true`;
 * only its later accepted call counts.
 */
function succeeded(entries: readonly ConversationEntryView[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== "tool-result" || entry.error || !entry.toolCallId) continue;
    let value = entry.result as { type?: unknown; value?: unknown; ok?: unknown } | undefined;
    if (value && value.type === "json") value = value.value as typeof value;
    if (value?.ok === true) ids.add(entry.toolCallId);
  }
  return ids;
}

function toolText(entry: ConversationEntryView): string | undefined {
  const args = entry.args as { text?: unknown; parts?: unknown } | undefined;
  if (entry.toolName === "reply_owner") return typeof args?.text === "string" ? args.text : undefined;
  if (entry.toolName !== "send_message" || !Array.isArray(args?.parts)) return undefined;
  const text = (args.parts as { kind?: unknown; text?: unknown }[])
    .filter((part) => part?.kind === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
  return text || undefined;
}

const hasWhisper = (messages: readonly AgentMessage[]) =>
  messages.some((message) => message.role === "custom" && message.type === "yesimbot.message" && (message.data as { whisper?: unknown }).whisper === true);

/** In a chat conversation: `reply_owner`, offered only in a turn the account holder's private word started. */
function whisperPlugin(): AgentPlugin {
  const replyOwner: AgentTool<z.infer<typeof REPLY_OWNER_SCHEMA>> = {
    name: "reply_owner",
    description: "私下回复主人（账号持有人）。只在主人私下对你说话的这一轮可用；群里其他人看不到这条回复。要在群里说话仍然用 send_message。",
    inputSchema: REPLY_OWNER_SCHEMA,
    execute: async ({ text }) => ({ ok: true, delivered: "owner", length: [...text].length }),
  };
  return {
    name: "owner-whisper",
    tools: [replyOwner],
    filterTools: (tools, context) => (hasWhisper(context.messages) ? tools : tools.filter((tool) => tool.name !== "reply_owner")),
    beforeToolCall: (call, context) =>
      call.toolName === "reply_owner" && !hasWhisper(context.messages) ? { type: "block", reason: "这一轮没有主人的私话" } : { type: "allow" },
  };
}

/** In the owner's own conversations: see every chat conversation of this bot and relay to its bot there, with the cross-chat skill. */
function brainPlugin(conversations: Conversations, source: ChannelContext, searchMaxBytes: number): SkillfulPlugin {
  // This conversation itself is no other one: a relay to it would wait on its own turn.
  const own = channelStorageDirectory(source);
  const others = async () => (await conversations.list()).filter(({ summary }) => summary.key !== own);
  const find = async (key: string) => (await others()).find(({ summary }) => summary.key === key)?.summary;
  // Its own conversation too (production, 2026-12-20: a background task delegated from the owner's chat could not read
  // that chat, and was told it did not exist).
  const anyConversation = async (key: string) => (await conversations.list()).find(({ summary }) => summary.key === key)?.summary;
  const list: AgentTool<z.infer<typeof LIST_CONVERSATIONS_SCHEMA>> = {
    name: "list_conversations",
    description: "列出你的其他会话（各平台的群聊、私聊和网页对话），最近活跃的在前。conversation 字段用于 read_conversation 和 relay_to_conversation。",
    inputSchema: LIST_CONVERSATIONS_SCHEMA,
    execute: async () => ({
      conversations: (await others()).slice(0, 1000).map(({ summary, name }) => ({
        conversation: summary.key,
        name,
        kind: summary.platform === WEB_CHAT.platform ? "网页对话" : summary.type === "direct" ? "私聊" : "群聊",
        platform: summary.platform,
        lastActivityAt: summary.lastActivityAt ? new Date(summary.lastActivityAt).toISOString() : null,
      })),
    }),
  };
  const read: AgentTool<z.infer<typeof READ_CONVERSATION_SCHEMA>> = {
    name: "read_conversation",
    description: "读某个会话最近的、或某个时间前后的聊天记录（群成员的话、你在那里发的消息、主人的私话和你的私下回复）；当前会话也能读。",
    inputSchema: READ_CONVERSATION_SCHEMA,
    execute: async ({ conversation, limit, around }) => {
      const summary = await anyConversation(conversation);
      if (!summary) return { ok: false, error: "conversation_not_found" };
      const count = Math.min(Math.max(limit ?? READ_DEFAULT, 1), READ_MAX);
      const lines = around ? await conversations.readAround(summary, Date.parse(around), count) : await conversations.read(summary, count);
      return { ok: true, messages: lines.map((line) => ({ at: new Date(line.at).toISOString(), from: line.who, text: line.text })) };
    },
  };
  const search: AgentTool<z.infer<typeof SEARCH_SCHEMA>> = {
    name: "search_conversations",
    description:
      "在主人自己的对话（网页对话和登记为主人账号的私聊）里找以前说过的话，已归档的旧对话也算。当前这段对话用 ctx_search，群聊和别人的私聊不在范围内。返回最相关的原句、时间、说话人和所在对话；看前后文用 read_conversation，填这里的 conversation 和 around=at。",
    inputSchema: SEARCH_SCHEMA,
    execute: async ({ query, also }, options) => {
      const { hits, unread } = await conversations.search(own, [query, ...(also ?? [])], searchMaxBytes, options.abortSignal);
      return {
        ok: true,
        hits: hits.map(({ at, who, ...hit }) => ({ ...hit, at: new Date(at).toISOString(), from: who })),
        ...(unread ? { note: `记录太多，最早的 ${unread} 段对话这次没有搜到，没找到不等于没说过` } : {}),
      };
    },
  };
  const relay: AgentTool<z.infer<typeof RELAY_SCHEMA>> = {
    name: "relay_to_conversation",
    description:
      "替主人向指定会话里的你完整转达私话，会立即唤醒目标会话；私话留在目标上下文里，聊天成员看不到。要交给目标的图片和文件放进 files。正文须保留事项、限制、执行时机和回复方式，不能只摘出问题。在目标会话创建或管理计划时，转达完整执行要求，由目标会话自己执行；当前会话的 schedule_* 不能指定其他会话。等目标本轮结束后返回其私下回复和实际发出的聊天消息。status=done 只表示目标本轮结束；若目标只返回后台子任务 queued/accepted，操作尚未核实完成。",
    inputSchema: RELAY_SCHEMA,
    execute: async ({ conversation, text, files: uris }, options) => {
      if (conversation === own) return { ok: false, error: "conversation_is_current", message: "这就是当前会话，不用转达，直接在这里处理。" };
      const summary = await find(conversation);
      if (!summary) return { ok: false, error: "conversation_not_found" };
      const files: ResourceOpenResult[] = [];
      if (uris?.length) {
        const resources = await conversations.resources(source);
        for (const uri of uris) {
          try {
            files.push(await resources.openStrict(uri, options.abortSignal));
          } catch (cause) {
            const code = resourceErrorCode(cause);
            if (!code) throw cause;
            return { ok: false, error: code, file: uri };
          }
        }
      }
      const run = conversations.whisper(summary, text, files);
      const waited = await Promise.race([
        run,
        new Promise<"running">((resolve) => {
          const timer = setTimeout(() => resolve("running"), RELAY_WAIT_MS);
          options.abortSignal?.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve("running");
          });
        }),
      ]);
      if (waited === "running") {
        run.catch((error: unknown) => log.warn("relay.failed_after_wait", { ...errorFields(error) }));
        return { ok: true, status: "running", note: "那边还在处理，稍后可以用 read_conversation 查看结果" };
      }
      const { result, outputs } = waited;
      if (result.kind === "closed") return { ok: false, error: "runtime_stopping" };
      const status = result.kind !== "run" ? result.kind : (result.outcome?.status ?? "done");
      return { ok: status === "done", status, privateReplies: outputs?.privateReplies ?? [], chatMessages: outputs?.chatMessages ?? [] };
    },
  };
  return {
    name: "global-brain",
    tools: [list, read, search, relay],
    skills: [{ ...CROSS_CHAT_SKILL, tools: [list.name, read.name, search.name, relay.name] }],
  };
}
