import { scryptSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { channelStorageDirectory } from "@yesimbot/contracts";
import { closeStateDb, configureStorage } from "@yesimbot/foundation";
import { CONVERSATION_PROFILE } from "koishi-plugin-yesimbot/kernel";
import { afterEach, expect, it } from "vitest";

import { MemoryLibrary } from "../../../core/src/memory/library.js";
import { NoteStore } from "../../../core/src/memory/store.js";
import { AccountStore } from "../src/accounts.js";
import { AdminAuth } from "../src/admin-auth.js";
import { BotGroups } from "../src/bot-groups.js";
import { ConfigStore } from "../src/config/store.js";
import { createInstanceTools } from "../src/instance-management.js";
import { webChatContext } from "../src/webui/chat-bot.js";
import { installMemory } from "../src/webui/memory.js";
import { fakeHost } from "./fixtures/fake-host.js";

const room = { type: "guild", platform: "onebot", selfId: "qqbot", channelId: "room", guildId: "room" } as const;
const web = channelStorageDirectory(webChatContext);
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "yesimbot-instance-memory-"));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  const ctx = fakeHost({ baseDir: root });
  closeStateDb();
  configureStorage({ dataRoot: root });
  cleanup.push(() => closeStateDb());
  const store = new NoteStore({ now: () => 1, timeZone: "Asia/Shanghai" });
  const entry = store.write({ channel: web, topic: "口味", summary: "吃的", text: "不吃香菜", sources: ["m1"] });
  store.write({ channel: channelStorageDirectory(room), topic: "群规", summary: "约定", text: "周五开会", sources: ["r1"] });
  Object.assign(ctx, { loader: { config: { plugins: {} } } });
  ctx.services.set("yesimbot", { config: {}, memory: new MemoryLibrary(store, async () => [webChatContext, room]) });
  const tools = createInstanceTools(ctx, new ConfigStore(ctx, { selfService: true }), {
    scope: webChatContext,
    bot: { platform: "web", selfId: "bot" } as never,
    profile: CONVERSATION_PROFILE,
    logSecrets: new Set(),
    groups: new BotGroups(
      "/nonexistent/groups.json",
      { now: () => 0 },
      () => {},
      async () => {},
      async () => "",
    ),
  });
  const call = (name: string, value: unknown = {}) => tools.find((tool) => tool.name === name)!.execute(value as never, {} as never);
  return { ctx, root, store, entry, call };
}

it("lists each conversation's topics and reads one conversation's entries", async () => {
  const { call, entry } = await fixture();
  expect(await call("instance_memory_read")).toEqual({
    conversations: expect.arrayContaining([
      { conversation: web, topics: ["口味"] },
      { conversation: channelStorageDirectory(room), topics: ["群规"] },
    ]),
  });
  expect(await call("instance_memory_read", { conversation: web })).toEqual({
    entries: [{ id: entry.id, topic: "口味", text: "不吃香菜", revision: 1, updatedAt: 1 }],
  });
});

it("changes and deletes an entry only against its current revision", async () => {
  const { call, entry, store } = await fixture();
  const target = { id: entry.id, revision: 1 };
  expect(await call("instance_memory_write", { action: "update", ...target })).toMatchObject({ status: "rejected", message: expect.stringContaining("text") });
  expect(await call("instance_memory_write", { action: "update", ...target, text: "不吃葱" })).toMatchObject({ revision: 2, text: "不吃葱" });
  expect(await call("instance_memory_write", { action: "delete", ...target })).toEqual({ error: "memory_revision_conflict", status: 409 });
  expect(await call("instance_memory_write", { action: "delete", ...target, revision: 2 })).toEqual({ deleted: true });
  expect(store.notes([web])).toEqual([]);
});

it("serves the account holder over HTTP and refuses members, logged-out sessions and other origins", async () => {
  const { ctx, root, entry, store } = await fixture();
  const credential = join(root, "owner.json");
  const salt = Buffer.alloc(16, 7);
  await writeFile(
    credential,
    JSON.stringify({ version: 1, username: "owner", salt: salt.toString("base64"), hash: scryptSync("correct", salt, 64).toString("base64") }),
  );
  const auth = new AdminAuth({ enabled: true, credentialFile: credential, sessionHours: 1 }, credential, { now: () => 0, timeZone: "Asia/Shanghai" });
  const cookie = `yesimbot_admin=${await auth.login("owner", "correct")}`;
  auth.accounts = new AccountStore(join(root, "accounts.json"), () => auth.ownerUsername());
  await auth.accounts.create("alice", "member-password-123");
  const member = `yesimbot_admin=${await auth.login("alice", "member-password-123")}`;
  const routes = new Map<string, (http: never) => Promise<void>>();
  Object.assign(ctx, {
    server: {
      get: (path: string, handler: (http: never) => Promise<void>) => routes.set(`GET ${path}`, handler),
      post: (path: string, handler: (http: never) => Promise<void>) => routes.set(`POST ${path}`, handler),
    },
  });
  installMemory(ctx, auth);
  const request = async (method: "GET" | "POST", session: string, body: unknown = {}, origin = "http://console.test") => {
    const headers: Record<string, string> = { cookie: session, origin, "content-type": "application/json" };
    const http = {
      status: 200,
      body: undefined as unknown,
      query: {},
      origin: "http://console.test",
      secure: false,
      request: { body },
      get: (name: string) => headers[name] ?? "",
      set() {},
    };
    await routes.get(`${method} /yesimbot/api/v1/memory`)!(http as never);
    return http;
  };
  const target = { action: "delete", id: entry.id, revision: 1 };
  expect((await request("GET", cookie)).body).toMatchObject({
    memories: expect.arrayContaining([expect.objectContaining({ id: entry.id, source: webChatContext })]),
  });
  expect((await request("GET", member)).status).toBe(403);
  expect((await request("POST", member, target)).status).toBe(403);
  expect((await request("POST", cookie, target, "http://foreign.test")).status).toBe(403);
  expect((await request("POST", cookie, { ...target, revision: 9 })).status).toBe(409);
  expect((await request("POST", cookie, { ...target, id: "missing" })).status).toBe(404);
  expect((await request("POST", cookie, { action: "update", id: entry.id, revision: 1, text: "不吃葱" })).body).toMatchObject({ text: "不吃葱", revision: 2 });
  await auth.logout(cookie);
  expect((await request("POST", cookie, { ...target, revision: 2 })).status).toBe(401);
  expect(store.notes([web])).toHaveLength(1);
});
