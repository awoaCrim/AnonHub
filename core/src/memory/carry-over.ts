import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { channelStorageDirectory } from "@yesimbot/contracts";
import { WEB_CHAT } from "@yesimbot/contracts/platforms";
import { errorFields, logger, newId, readJson, stateDb } from "@yesimbot/foundation";
import { z } from "zod/v4";

import type { ChannelContext } from "../channels/index.js";
import type { NoteStore } from "./store.js";
import type { CarriedEntry } from "./types.js";

const log = logger("yesimbot.memory");

/** Where a memory goes by its old type, word for word. */
const TOPICS: Readonly<Record<string, readonly [topic: string, summary: string]>> = {
  preference: ["偏好", "各人的偏好和习惯"],
  fact: ["事实", "已确认的事实"],
  knowledge: ["事实", "已确认的事实"],
  relationship: ["人际关系", "人和人之间的关系"],
  event: ["发生过的事", "有日期的事情和安排"],
  experience: ["经验", "踩过的坑和说好的做法"],
};

const EVIDENCE = z.object({
  messages: z.array(z.looseObject({ platform: z.string(), selfId: z.string(), messageId: z.string(), channel: z.looseObject({ id: z.string() }) })),
});

const ATTACHMENTS = z.array(z.looseObject({ index: z.number().int(), name: z.string().optional() }));

/** The account holder's first web conversation: what no conversation can be found for is theirs to see. */
const OWNER: ChannelContext = { type: "direct", ...WEB_CHAT };

interface OldMemory {
  readonly id: string;
  readonly type: string;
  readonly content: string;
  readonly channel_type: string | null;
  readonly platform: string | null;
  readonly guild_id: string | null;
  readonly channel_id: string | null;
  readonly self_id: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

interface OldSchedule {
  readonly title: string;
  readonly notes: string;
  readonly type: string;
  readonly platform: string;
  readonly self_id: string;
  readonly channel_id: string;
  readonly created_at: string;
}

interface Place {
  readonly type?: string | null;
  readonly platform: string | null;
  readonly selfId: string | null;
  readonly channelId: string | null;
  readonly guildId?: string | null;
}

export interface CarryOverDeps {
  readonly dataRoot: string;
  readonly store: NoteStore;
  readonly conversations: () => Promise<readonly ChannelContext[]>;
  /** Keeps a file with a conversation and names its asset. */
  readonly keep: (context: ChannelContext, bytes: Uint8Array) => Promise<string>;
}

/**
 * Up to v0.2.10 memories were kept in `memorizer_items` (their messages and files under `memorizer/`) and a schedule had
 * notes of its own. The desktop app updates itself on data nobody runs a script on, so what is left of either goes into
 * the notes of the conversation it came from, once: the old table, column and folder are gone afterwards. A failure
 * leaves all of it for the next start.
 */
export async function carryOverMemories(deps: CarryOverDeps): Promise<void> {
  const db = stateDb();
  const memories = hasColumn(db, "memorizer_items", "content");
  const schedules = hasColumn(db, "schedule_tasks", "notes");
  if (!memories && !schedules) return;
  const folder = join(deps.dataRoot, "memorizer");
  try {
    const known = await deps.conversations();
    const entries: CarriedEntry[] = [];
    if (memories) {
      const rows = db.prepare("SELECT * FROM memorizer_items WHERE status = 'active' ORDER BY created_at, rowid").all() as unknown as OldMemory[];
      for (const row of rows) entries.push(await carried(row, folder, known, deps.keep));
    }
    if (schedules) {
      const rows = db.prepare("SELECT * FROM schedule_tasks WHERE trim(coalesce(notes, '')) != ''").all() as unknown as OldSchedule[];
      for (const row of rows) {
        const context = homeOf({ type: row.type, platform: row.platform, selfId: row.self_id, channelId: row.channel_id }, known);
        const at = Date.parse(row.created_at);
        entries.push({
          id: newId(),
          channel: channelStorageDirectory(context),
          topic: `定时任务：${row.title}`,
          summary: "这个定时任务的做法，执行前先看",
          text: row.notes.trim(),
          sources: [],
          revision: 1,
          createdAt: at,
          updatedAt: at,
        });
      }
    }
    deps.store.adopt(entries, () => {
      if (memories) db.exec("DROP TABLE memorizer_items");
      if (schedules) db.exec("ALTER TABLE schedule_tasks DROP COLUMN notes");
    });
    await rm(folder, { recursive: true, force: true });
    log.info("memory.carried_over", { entries: entries.length, conversations: new Set(entries.map((entry) => entry.channel)).size });
  } catch (error) {
    log.error("memory.carry_over_failed", { ...errorFields(error) });
  }
}

async function carried(row: OldMemory, folder: string, known: readonly ChannelContext[], keep: CarryOverDeps["keep"]): Promise<CarriedEntry> {
  const messages = await messagesOf(row.id, folder);
  // A memory shared by all conversations did not say where it came from; its messages do.
  const first = messages[0];
  const context = homeOf(
    row.channel_id || !first
      ? { type: row.channel_type, platform: row.platform, selfId: row.self_id, channelId: row.channel_id, guildId: row.guild_id }
      : { platform: first.platform, selfId: first.selfId, channelId: first.channel.id },
    known,
  );
  const files = join(folder, "attachments", row.id);
  const attachments: string[] = [];
  for (const item of (await readJson(join(files, "index.json"), ATTACHMENTS)) ?? [])
    attachments.push(`附件：${item.name ?? "文件"} asset://${await keep(context, await readFile(join(files, String(item.index))))}`);
  const [topic, summary] = TOPICS[row.type] ?? TOPICS.fact!;
  const channel = channelStorageDirectory(context);
  return {
    id: row.id,
    channel,
    topic,
    summary,
    text: [row.content.trim(), ...attachments].join("\n"),
    sources: [
      ...new Set(
        messages
          .filter((message) => message.platform === context.platform && message.selfId === context.selfId && message.channel.id === context.channelId)
          .map((message) => message.messageId),
      ),
    ].map((messageId) => ({ channel, messageId })),
    revision: 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The messages a memory rests on; a damaged file costs it those, not the memory. */
async function messagesOf(id: string, folder: string): Promise<z.output<typeof EVIDENCE>["messages"]> {
  try {
    return (await readJson(join(folder, "evidence", `${id}.json`), EVIDENCE))?.messages ?? [];
  } catch (error) {
    log.warn("memory.evidence_unreadable", { id, ...errorFields(error) });
    return [];
  }
}

/** The conversation of that place, also when its folder is gone; the account holder's when the place names none. */
function homeOf(place: Place, known: readonly ChannelContext[]): ChannelContext {
  const { type, platform, selfId, channelId } = place;
  const found = known.find(
    (context) => context.platform === platform && context.selfId === selfId && context.channelId === channelId && (!type || context.type === type),
  );
  if (found) return found;
  if (!platform || !selfId || !channelId) return OWNER;
  if (type === "direct") return { type, platform, selfId, channelId, userId: channelId.replace(/^private:/, "") };
  const guildId = place.guildId || channelId;
  return type === "guild" || type === "channel" ? { type, platform, selfId, channelId, guildId } : OWNER;
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== undefined;
}
