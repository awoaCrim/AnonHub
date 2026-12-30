import type { AgentTool } from "@yesimbot/agent-runtime";
import { formatForModel, type Clock } from "@yesimbot/foundation";
import { z } from "zod/v4";

import type { ChannelContext } from "../channels/index.js";
import { guarded, refuse } from "./errors.js";
import { checkSources, containsCredential, messageText } from "./evidence.js";
import { renderDirectory, renderNote } from "./render.js";
import { topicName, type NoteStore } from "./store.js";
import type { MemoryNote, ReadMessages, ReadSources } from "./types.js";

const RECALL_SCHEMA = z.strictObject({
  topic: z.string().describe("打开这个主题的整篇，照目录里「」中的名称写").optional(),
  id: z.string().describe("看这一段（方括号里的 ID）依据的原始消息").optional(),
  query: z.string().describe("不知道在哪个主题时，用空格隔开几个关键词来搜；命中任一个词的段落都列出，命中多的主题在前").optional(),
});

const REMEMBER_SCHEMA = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("write"),
    topic: z
      .string()
      .min(1)
      .describe("记在哪个主题下：已有的主题照「」中的原名写，不带后面的说明；没有合适的才新开。一个人、一个长期约定、一类踩过的坑各是一个主题"),
    summary: z.string().min(1).describe("一句话说明这个主题记的是什么；新主题必填，已有主题只在范围变了时改写").optional(),
    text: z.string().min(1).describe("这一段的完整内容，只记一件事；以后单独看也能照着做对"),
    sources: z.array(z.string()).min(1).describe("支持这段内容的消息 messageId，逐字复制"),
    replaces: z.array(z.string()).describe("被这一段取代的旧段落 ID（方括号里的）；事情变了或记错了就填，不另写一段互相矛盾的").optional(),
  }),
  z.strictObject({
    action: z.literal("forget"),
    ids: z.array(z.string()).min(1).describe("已经不成立的段落 ID（方括号里的）"),
  }),
]);

export interface MemoryToolOptions {
  readonly context: ChannelContext;
  /** The conversation's storage directory, where what it remembers is kept. */
  readonly channel: string;
  /** The conversations whose notes it reads as one, itself among them. */
  readonly channels: () => Promise<readonly string[]>;
  readonly store: NoteStore;
  readonly clock: Clock;
  readonly readMessages: ReadMessages;
  readonly readSources: ReadSources;
}

export function createRecallTool({ channels, store, clock, readSources }: Pick<MemoryToolOptions, "channels" | "store" | "clock" | "readSources">): AgentTool {
  const recall: AgentTool<z.infer<typeof RECALL_SCHEMA>> = {
    name: "recall",
    description: "读长期记忆：按 topic 打开一篇，按 query 搜段落，按 id 看一段依据的原话，都不填则列出全部主题。",
    inputSchema: RECALL_SCHEMA,
    execute: guarded(async ({ topic, id, query }: z.infer<typeof RECALL_SCHEMA>) => {
      if (id !== undefined) {
        const entry = store.find(await channels(), id);
        const messages = await readSources(entry.sources);
        return {
          text: entry.text,
          sources: messages.map((message) => ({
            messageId: message.messageId,
            at: formatForModel(message.timestamp, clock),
            from: message.user.name || message.user.id,
            text: messageText(message),
          })),
        };
      }
      const notes = store.notes(await channels());
      const chosen = topic === undefined ? notes : notes.filter((note) => note.topic === topicName(topic));
      const found = query?.trim() ? search(chosen, query) : topic === undefined ? undefined : chosen;
      if (found?.length) return { notes: found.map(renderNote).join("\n\n") };
      return { ...(found ? { found: false } : {}), topics: renderDirectory(notes, clock) };
    }),
  };
  return recall as AgentTool;
}

export function createRememberTool({ context, channel, channels, store, readMessages }: MemoryToolOptions): AgentTool {
  const remember: AgentTool<z.infer<typeof REMEMBER_SCHEMA>> = {
    name: "remember",
    // When and what to remember is the system prompt's; the fields describe themselves.
    description: "写入（action=write）或忘掉（action=forget）长期记忆里的一段。",
    inputSchema: REMEMBER_SCHEMA,
    execute: guarded(async (input: z.infer<typeof REMEMBER_SCHEMA>) => {
      if (input.action === "forget") return { forgotten: store.forget(await channels(), input.ids) };
      if ([input.topic, input.summary ?? "", input.text].some(containsCredential)) throw refuse("memory_credential");
      const sources = await checkSources(readMessages, context, input.sources);
      const { id, topic, text } = store.write({ channel, among: await channels(), ...input, sources });
      return { saved: true, id, topic, text };
    }),
  };
  return remember as AgentTool;
}

/** The matching entries of each note, the notes with more matched words first. */
function search(notes: readonly MemoryNote[], query: string): MemoryNote[] {
  const terms = [
    ...new Set(
      query
        .toLocaleLowerCase()
        .split(/[\s\p{P}]+/u)
        .filter(Boolean),
    ),
  ];
  const matched = (text: string) => terms.filter((term) => text.toLocaleLowerCase().includes(term)).length;
  return notes
    .map((note) => {
      const title = matched(`${note.topic}\n${note.summary}`);
      const entries = title ? note.entries : note.entries.filter((entry) => matched(entry.text));
      return { note: { ...note, entries }, score: title + Math.max(0, ...entries.map((entry) => matched(entry.text))) };
    })
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score)
    .map(({ note }) => note);
}
