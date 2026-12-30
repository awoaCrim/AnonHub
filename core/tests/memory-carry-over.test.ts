import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { channelStorageDirectory } from "@yesimbot/contracts";
import { closeStateDb, configureLogging, configureStorage, manualClock, stateDb } from "@yesimbot/foundation";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { ChannelContext } from "../src/channels/index.js";
import { Channels } from "../src/channels/index.js";
import { carryOverMemories } from "../src/memory/carry-over.js";
import { NoteStore } from "../src/memory/store.js";

/** The table as v0.2.10 made it. */
const OLD_TABLE = `CREATE TABLE memorizer_items (
    id TEXT NOT NULL PRIMARY KEY,
    type TEXT NOT NULL,
    content TEXT NOT NULL,
    scope TEXT NOT NULL,
    tenant_id TEXT,
    visibility TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    channel_type TEXT,
    platform TEXT,
    guild_id TEXT,
    channel_id TEXT,
    self_id TEXT,
    user_id TEXT,
    importance REAL NOT NULL,
    confidence REAL NOT NULL,
    tags TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_accessed_at INTEGER NOT NULL,
    access_count INTEGER NOT NULL,
    forgotten_at INTEGER,
    embedding TEXT,
    embedding_model TEXT
  )`;
const dm: ChannelContext = { type: "direct", platform: "onebot", selfId: "bot", channelId: "private:alice", userId: "alice" };
const room: ChannelContext = { type: "guild", platform: "onebot", selfId: "bot", channelId: "room", guildId: "room" };
const owner: ChannelContext = { type: "direct", platform: "web", selfId: "bot", channelId: "owner", userId: "owner" };

let root: string;
let channels: Channels;
let store: NoteStore;
let events: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "yesimbot-carry-"));
  closeStateDb();
  configureStorage({ dataRoot: root });
  events = [];
  configureLogging({ sink: (record) => events.push(record.event) });
  channels = new Channels({ basePath: root });
  store = new NoteStore(manualClock(9_000));
  await channels.resolve(dm);
  await channels.resolve(room);
});
afterEach(async () => {
  closeStateDb();
  await rm(root, { recursive: true, force: true });
});

const carry = () =>
  carryOverMemories({
    dataRoot: root,
    store,
    conversations: () => channels.contexts(),
    keep: async (context, bytes) => (await channels.resolve(context)).resources.assets.put(bytes),
  });

/** One row of the old table; the columns nobody reads any more are filled in. */
function old(id: string, type: string, content: string, from: ChannelContext | undefined, more: Record<string, string | number> = {}) {
  const row = {
    id: `${id}-0000-0000`,
    type,
    content,
    scope: from ? "channel" : "shared",
    visibility: from ? "conversation" : "shared",
    channel_type: from?.type ?? null,
    platform: from?.platform ?? "onebot",
    guild_id: from && "guildId" in from ? (from.guildId ?? null) : null,
    channel_id: from?.channelId ?? null,
    self_id: from?.selfId ?? null,
    importance: 1,
    confidence: 1,
    tags: "[]",
    status: "active",
    created_at: 1_000,
    updated_at: 2_000,
    last_accessed_at: 2_000,
    access_count: 0,
    ...more,
  };
  const columns = Object.keys(row);
  stateDb()
    .prepare(`INSERT INTO memorizer_items (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
    .run(...Object.values(row));
  return row.id;
}

async function evidence(id: string, from: ChannelContext, messageIds: string[]) {
  await mkdir(join(root, "memorizer/evidence"), { recursive: true });
  const messages = messageIds.map((messageId) => ({
    platform: from.platform,
    selfId: from.selfId,
    channel: { id: from.channelId, type: 1 },
    messageId,
    parts: [],
  }));
  await writeFile(join(root, "memorizer/evidence", `${id}.json`), JSON.stringify({ memoryId: id, messages }));
}

const notes = (context: ChannelContext) =>
  store.notes([channelStorageDirectory(context)]).map((note) => [note.topic, ...note.entries.map((entry) => entry.text)]);

it("moves every memory word for word into the notes of the conversation it came from, once", async () => {
  stateDb().exec(OLD_TABLE);
  await evidence(old("aaaaaaaa", "preference", "Alice 不吃香菜", dm), dm, ["m1", "m2", "m1"]);
  old("bbbbbbbb", "event", "周五开会", room);
  old("cccccccc", "relationship", "已经忘掉的", dm, { status: "forgotten" });
  await evidence(old("dddddddd", "knowledge", "群里分享的", undefined), room, ["m3"]);
  old("eeeeeeee", "fact", "不知道哪来的", undefined);
  const gone = { ...dm, channelId: "private:bob", userId: "bob" } as ChannelContext;
  old("ffffffff", "experience", "会话目录没了", gone);
  // A note already written since the update keeps its own line.
  store.write({ channel: channelStorageDirectory(dm), topic: "偏好", summary: "新写的一行", text: "喜欢猫", sources: ["m9"] });
  await carry();
  expect(notes(dm)).toEqual([["偏好", "Alice 不吃香菜", "喜欢猫"]]);
  const [note] = store.notes([channelStorageDirectory(dm)]);
  expect(note!.summary).toBe("新写的一行");
  expect(note!.entries[0]).toMatchObject({
    id: "aaaaaaaa-0000-0000",
    sources: ["m1", "m2"].map((messageId) => ({ channel: channelStorageDirectory(dm), messageId })),
    createdAt: 1_000,
    updatedAt: 2_000,
  });
  expect(notes(room).sort()).toEqual([
    ["事实", "群里分享的"],
    ["发生过的事", "周五开会"],
  ]);
  expect(notes(owner)).toEqual([["事实", "不知道哪来的"]]);
  expect(notes(gone)).toEqual([["经验", "会话目录没了"]]);
  await expect(access(join(root, "memorizer"))).rejects.toThrow();
  expect(stateDb().prepare("SELECT name FROM sqlite_master WHERE name = 'memorizer_items'").get()).toBeUndefined();
  events = [];
  await carry();
  expect(store.all()).toHaveLength(6);
  expect(events).toEqual([]);
});

it("keeps a memory's files with its conversation", async () => {
  stateDb().exec(OLD_TABLE);
  const id = old("aaaaaaaa", "fact", "Alice 的猫", dm);
  await mkdir(join(root, "memorizer/attachments", id), { recursive: true });
  await writeFile(join(root, "memorizer/attachments", id, "1"), "picture");
  await writeFile(
    join(root, "memorizer/attachments", id, "index.json"),
    JSON.stringify([{ index: 1, name: "猫.png", mediaType: "image/png", byteLength: 7, sha256: "x", messageId: "m1" }]),
  );
  await carry();
  const [[, text]] = notes(dm) as [[string, string]];
  const asset = /^Alice 的猫\n附件：猫\.png asset:\/\/([0-9a-f]{32})$/.exec(text)![1]!;
  expect(await readFile(join((await channels.resolve(dm)).root, "assets", asset), "utf8")).toBe("picture");
});

it("moves what a schedule's notes said into its conversation", async () => {
  stateDb().exec(
    "CREATE TABLE schedule_tasks (id TEXT, title TEXT, notes TEXT, type TEXT, platform TEXT, self_id TEXT, channel_id TEXT, user_id TEXT, created_at TEXT)",
  );
  const add = stateDb().prepare("INSERT INTO schedule_tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  add.run("1", "签到", " 先登录再点签到 ", "direct", "onebot", "bot", "private:alice", "alice", "2026-12-01T00:00:00.000Z");
  add.run("2", "日报", null, "guild", "onebot", "bot", "room", null, "2026-12-01T00:00:00.000Z");
  await carry();
  expect(notes(dm)).toEqual([["定时任务:签到", "先登录再点签到"]]);
  expect(notes(room)).toEqual([]);
  expect(stateDb().prepare("SELECT * FROM schedule_tasks").all()).toHaveLength(2);
  expect(stateDb().prepare("SELECT name FROM pragma_table_info('schedule_tasks') WHERE name = 'notes'").get()).toBeUndefined();
});

it("keeps a memory whose evidence is damaged, and leaves everything for the next start when a file cannot be kept", async () => {
  stateDb().exec(OLD_TABLE);
  const damaged = old("aaaaaaaa", "fact", "证据坏了", dm);
  await evidence(damaged, dm, ["m1"]);
  await writeFile(join(root, "memorizer/evidence", `${damaged}.json`), "{broken");
  const files = join(root, "memorizer/attachments", old("bbbbbbbb", "fact", "有图片", dm));
  await mkdir(files, { recursive: true });
  await writeFile(join(files, "index.json"), JSON.stringify([{ index: 1, name: "图.png" }]));
  await carry();
  expect(events).toEqual(["memory.evidence_unreadable", "memory.carry_over_failed"]);
  expect(store.all()).toEqual([]);
  await writeFile(join(files, "1"), "picture");
  await carry();
  expect(notes(dm)).toEqual([["事实", "证据坏了", expect.stringMatching(/^有图片\n附件：图\.png asset:/)]]);
});
