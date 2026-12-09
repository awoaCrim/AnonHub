import type { AgentTool } from "@yesimbot/agent-runtime";
import { channelStorageDirectory } from "@yesimbot/contracts";
import { textPart } from "@yesimbot/contracts/parts";
import { webChatUser } from "@yesimbot/contracts/platforms";
import { contentHash, errorFields, newId } from "@yesimbot/foundation";
import { CHANNEL_TYPE, groupChatBrief, pagedLines, type ChannelContext, type GroupMessage, type GroupWord } from "koishi-plugin-yesimbot/kernel";
import { z } from "zod/v4";

import type { BotGroups } from "../bot-groups.js";
import { listChannelSessions } from "../conversation-history.js";
import type { Host } from "../host.js";
import { log } from "../log.js";
import type { BotGroup } from "../shared/agents.js";
import { webConversationContext } from "./chat-bot.js";
import type { installChat } from "./chat.js";

/** The web conversation the main bot takes part in a group from. */
export const groupConversation = (id: string) => contentHash(id).slice(0, 8);

/** That conversation's channel ID, which its own schedules carry. */
export const groupChannel = (id: string) => webChatUser(groupConversation(id));

/** That conversation as a task's `channel`. */
export const groupStorage = (id: string) => channelStorageDirectory(webConversationContext(groupConversation(id)));

interface Login {
  readonly username: string;
  readonly authenticated: () => boolean;
}

/**
 * The main bot in the groups: each is a conversation of its own with it, run like the private chat (its character, its
 * tools, work handed over in the background and the results coming back). What it sends there is said in the group.
 */
export function installGroupChat(ctx: Host, chat: ReturnType<typeof installChat>, groups: () => BotGroups) {
  let core: Host["yesimbot"] | undefined;
  /** Whose login is behind the account holder's latest word in a group. */
  const logins = new Map<string, Login>();
  /** Words reach the main bot in the order they were said. */
  const tails = new Map<string, Promise<unknown>>();
  const runtime = () => {
    if (!core) throw new Error("runtime_not_ready");
    return core;
  };
  const groupOf = async (conversation: string) => (await groups().list()).find((group) => groupConversation(group.id) === conversation);
  const brief = async (group: BotGroup) => {
    const { characters, agents } = runtime().tasks;
    const bots = [
      ...((await characters?.list()) ?? []).filter((bot) => bot.id !== characters?.main).map((bot) => ({ name: bot.name, duty: bot.about })),
      ...(await agents.list()),
    ];
    return groupChatBrief(
      group.title,
      bots.filter((bot) => group.members.includes(bot.name)),
    );
  };
  const capability: AgentTool["capability"] = { platforms: ["web"], contexts: ["direct"], sensitive: false, executionKind: "communication" };
  /** In the private chat: work for several bots goes to a group. */
  const assign = (context: ChannelContext): AgentTool<{ group: string; text: string }> => ({
    name: "group_assign",
    capability,
    description:
      "把一件要几个 bot 来回配合、互相看得到过程的事交给一个群聊：以你的身份发到群里，由群里的你带着成员做，做完结果会回到这里。一个 bot 能独立做完的事用 task_create，不用群。group 写群的名称或编号，没有合适的群先用 instance_group_write 建（在 instance-admin 技能里）。text 写清要做什么、期望的结果和约束，群里看不到这里的对话；知道第一步归谁就 @ 它，不写 @ 就由群里的你来分派。",
    inputSchema: z.strictObject({ group: z.string().min(1).max(40), text: z.string().min(1).max(16000) }),
    execute: async ({ group: wanted, text }) => {
      const rows = await groups().list();
      const named = rows.filter((row) => row.id === wanted || row.title === wanted.replace(/^#\s*/, "").trim());
      if (named.length !== 1)
        return { error: named.length ? "group_ambiguous" : "group_not_found", groups: rows.map(({ id, title, members }) => ({ id, title, members })) };
      const { id, title } = named[0]!;
      chat.authenticate(groupConversation(id), chat.loginOf(context));
      await runtime().tasks.spoke(id, { id: newId(), text }, { handed: true });
      return { ok: true, group: title };
    },
  });
  /** In a group: a word for one member alone. */
  const whisper = (id: string): AgentTool<{ to: string; text: string }> => ({
    name: "group_whisper",
    capability,
    description:
      "在群里私下对一个成员说话：只有它会收到并被叫醒，别的 bot 看不到；它的回复也只发给你。用于不该让其他成员看到、或会干扰它们的话。to 写成员的名字。",
    inputSchema: z.strictObject({ to: z.string().min(1).max(40), text: z.string().min(1).max(16000) }),
    execute: async ({ to, text }) => {
      const name = to.trim().replace(/^@/, "");
      const members = (await groups().list()).find((row) => row.id === id)?.members ?? [];
      if (!members.includes(name)) return { error: "group_member_unknown", members };
      await runtime().tasks.whisper(id, name, { id: newId(), text });
      return { ok: true };
    },
  });
  /** In a group: earlier messages, a page at a time. */
  const history = (id: string): AgentTool<{ before?: string }> => ({
    name: "group_history",
    capability,
    description: "往上翻这个群的聊天记录，一次最多 20 条。before 填提示里给的消息编号，或者上一页第一行「before 填」后面的编号；不填从最新的开始。",
    inputSchema: z.strictObject({ before: z.string().min(1).max(100).optional() }),
    execute: async ({ before }) => runtime().tasks.groupHistory(id, await runtime().tasks.mainName(), before),
  });
  /** In a group: what came of it goes back to the private chat. */
  const report = (id: string): AgentTool<{ result: string }> => ({
    name: "group_report",
    capability,
    description:
      "把这个群里做完（或做不下去）的事告诉单聊里的你，由它转告主人。只用于从单聊交到群里的事；主人直接在群里说的事，在群里回答就行。result 写清结论、产物位置和没做完的部分。",
    inputSchema: z.strictObject({ result: z.string().min(1).max(16000) }),
    execute: async ({ result }) => {
      const context = await chat.context();
      const group = (await groups().list()).find((row) => row.id === id);
      void runtime()
        .messenger.post(
          {
            platform: context.platform,
            selfId: context.selfId!,
            timestamp: ctx.clock.now(),
            channel: { id: context.channelId, type: CHANNEL_TYPE.direct },
            user: { id: context.channelId },
            eventType: "group.report",
            text: `你交给群聊「${group?.title ?? id}」的事有了结果（不是新的用户请求）：${JSON.stringify(result)}。把结论告诉主人；没做完又没有被真正阻塞时，用 group_assign 让群里接着做。`,
          },
          { trigger: true, ifBusy: "defer", historyMode: "event" },
        )
        .catch((error: unknown) => log.warn("groups.report_failed", { ...errorFields(error) }));
      return { ok: true };
    },
  });
  ctx.inject(["yesimbot"], (scope) => {
    const current = scope.yesimbot;
    core = current;
    const dispose = current.agent.use({
      id: "yesimbot-web-groups",
      setup: async (context, _bot, options) => {
        if (options?.executionRole && options.executionRole !== "main") return null;
        const conversation = chat.conversationOf(context);
        if (conversation === undefined) return null;
        const group = await groupOf(conversation);
        if (!group) return { name: "web-groups", tools: [assign(context)] };
        const prompt = await brief(group);
        return { name: "web-group", tools: [report(group.id), whisper(group.id), history(group.id)], appendSystemPrompt: () => prompt };
      },
    });
    scope.on("dispose", () => {
      dispose();
      if (core === current) core = undefined;
    });
  });
  chat.attachmentsOf(async (conversation) => !!(await groupOf(conversation)));
  ctx.on(
    "dispose",
    chat.onSpoke((conversation, message) => {
      void (async () => {
        const group = await groupOf(conversation);
        if (group) await runtime().tasks.spoke(group.id, message);
      })().catch((error: unknown) => log.warn("groups.main_word_failed", { ...errorFields(error) }));
    }),
  );
  const hear = (conversation: string, message: GroupMessage, wake: boolean, text = message.text, name = message.agent) =>
    runtime().messenger.hear(
      webConversationContext(conversation),
      {
        messageId: message.id ?? `${message.at}`,
        user: message.from === "owner" ? { id: webChatUser(conversation), name: "主人" } : { id: `bot:${message.agent}`, name, isBot: true },
        timestamp: message.at,
        parts: [textPart(text)],
      },
      wake,
    );
  const deliver = async (id: string, { message, wake, note }: GroupWord) => {
    const group = (await groups().list()).find((row) => row.id === id);
    if (!group) return;
    const conversation = groupConversation(id);
    const context = webConversationContext(conversation);
    // It answers with the private chat's model; changed members build its prompt anew, once its turn there has ended.
    const choices = { ...(await chat.choices()), prompt: await brief(group) };
    const before = runtime().overrides.get(context);
    if (before?.prompt !== choices.prompt || before.chatModel !== choices.chatModel) await chat.idle(conversation);
    await runtime().overrides.set(context, choices);
    if (!(await runtime().conversation.read(context, { limit: 1 })).length) {
      // New in the group, it is given the newest of what was said there before; `group_history` reads further back.
      const said = pagedLines((await runtime().tasks.groupLog.read(id)).filter((row) => row.id !== message.id && row.at <= message.at)).join("\n");
      if (said) await hear(conversation, { ...message, id: `${message.id}-before`, from: "owner" }, false, `（背景，不是新的要求）群里之前的消息：\n${said}`);
    }
    const login = logins.get(id);
    if (message.from === "owner" && wake && login)
      await chat.receive(login.username, message.text + note, message.id!, message.at, conversation, login.authenticated);
    else if (message.from === "agent" && message.agent === (await runtime().tasks.mainName())) {
      const said = `（你在单聊里替主人交到这个群的事，由你带着做完，有结论时用 group_report 告诉单聊）\n${message.text}${note}`;
      await hear(conversation, message, wake, said, "单聊里的你");
    } else await hear(conversation, message, wake, `${message.to ? "（私聊你）" : ""}${message.text}${note}`);
  };
  return {
    /** The account holder is about to speak in a group. */
    login: (id: string, login: Login) => {
      logins.set(id, login);
      chat.authenticate(groupConversation(id), login.authenticated);
    },
    /** The conversation the members work in the name of. */
    origin: (id: string): ReturnType<Host["yesimbot"]["taskOrigin"]> => runtime().taskOrigin(webConversationContext(groupConversation(id))),
    tell: (id: string, word: GroupWord): Promise<void> => {
      const run = (tails.get(id) ?? Promise.resolve()).then(() => deliver(id, word));
      tails.set(
        id,
        run.catch(() => {}),
      );
      return run;
    },
    replying: (id: string) => chat.typingIn(groupConversation(id)),
    /** The group is gone: its conversation ends, with the work under way for it. */
    forget: async (id: string) => {
      logins.delete(id);
      tails.delete(id);
      const context = webConversationContext(groupConversation(id));
      // It never took part: there is no conversation to end.
      if (!(await listChannelSessions(ctx, groupStorage(id), () => true).catch(() => [])).length) return;
      const location = await runtime().conversation.locate(context);
      await runtime().conversation.archive(location);
    },
  };
}
