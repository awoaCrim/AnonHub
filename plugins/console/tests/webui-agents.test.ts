import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import type { AgentTool } from "@yesimbot/agent-runtime";
import { createRoleCard } from "@yesimbot/character-cards";
import { blankRoleCardText } from "@yesimbot/contracts/role-cards";
import { afterEach, expect, it, vi } from "vitest";

import { Instructions } from "../../../core/src/agents/instructions.js";
import { Tasks } from "../../../core/src/tasks/manager.js";
import { answering, installAgents } from "../src/webui/agents.js";
import { TopicRegistry } from "../src/webui/topics.js";

// User, 2026-12-02: the main bot sets up the 子 bot, and the account holder can too.
const dirs: string[] = [];
const started: Tasks[] = [];
afterEach(async () => {
  // A task still writes its files until it has stopped.
  await Promise.all(started.splice(0).map((tasks) => tasks.stop()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const COMPUTER = "0b0d6c4e-6a53-4d6e-9f3b-2f3a8f0f8a11";

/** The owner's open web conversation. */
const WEB_CONTEXT = { type: "direct", platform: "web", channelId: "webui", selfId: "webui", userId: "webui" };

/** A 1×1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

async function fixture() {
  const path = await mkdtemp(join(tmpdir(), "yib-webui-agents-"));
  dirs.push(path);
  const tasks = new Tasks(path, {
    prepare: vi.fn(),
    notify: vi.fn(),
    diagnostic: vi.fn(),
    changed: vi.fn(),
    computers: async () => [{ id: COMPUTER, name: "办公室的电脑" }],
    open: async (_origin, uri) => {
      if (uri !== "asset://png") throw new Error("resource_not_found");
      return { bytes: new Uint8Array(PNG), mediaType: "image/png" };
    },
  });
  started.push(tasks);
  const instructions = new Instructions({ path: (character = "") => join(path, character, "AGENTS.md") }, () => () => {});
  const routes = new Map<string, (http: unknown) => unknown>();
  const current = { session: { role: "owner" } as { role: string } | undefined };
  const topics = new TopicRegistry();
  const authenticate = vi.fn(async (_check: () => boolean) => {});
  const schedules = { list: vi.fn(async (): Promise<{ id: string; revision: string; groupId?: string }[]> => []), delete: vi.fn(async () => {}) };
  const ctx = {
    baseDir: path,
    clock: { now: () => 1000 },
    get: (name: string) => (name === "yesimbot" ? { schedules } : undefined),
    on: vi.fn(),
    inject: vi.fn((_deps: unknown, callback: (scope: unknown) => void) =>
      callback({
        yesimbot: {
          tasks,
          instructions,
          agent: { use: vi.fn(() => () => {}), toolGroups: () => [{ name: "poe2brain", tools: ["poe2brain-poe2_status"] }] },
          taskOrigin: async (scope: unknown) => ({ scope, channel: "web", session: "s.jsonl" }),
        },
        on: vi.fn(),
      }),
    ),
    server: {
      post: (route: string, handler: (http: unknown) => unknown) => routes.set(route, handler),
      get: (route: string, handler: (http: unknown) => unknown) => routes.set(`GET ${route}`, handler),
    },
  };
  const saved = installAgents(ctx as never, { sessionFromCookie: () => current.session, sameOrigin: () => true } as never, topics, {
    context: async () => WEB_CONTEXT as never,
    conversationOf: () => "",
    authenticate,
    typingIn: () => false,
    subscribe: () => () => {},
    onSpoke: () => () => {},
    attachmentsOf: () => {},
  } as never).characterSaved;
  return {
    path,
    tasks,
    instructions,
    saved,
    authenticate,
    current,
    topics,
    schedules,
    post: async (body: unknown, route = "/yesimbot/api/v1/agents", query: Record<string, string> = {}) => {
      const raw = body instanceof Uint8Array;
      const http = {
        status: 200,
        body: undefined as unknown,
        type: "",
        set: vi.fn(),
        get: () => "application/json",
        query,
        request: { body },
        req: raw ? Readable.from([Buffer.from(body)]) : undefined,
      };
      await routes.get(route)!(http);
      return http;
    },
    get: async (route: string, query: Record<string, string>) => {
      const http = { status: 200, body: undefined as unknown, type: "", set: vi.fn(), get: () => undefined, query };
      await routes.get(`GET ${route}`)!(http);
      return http;
    },
  };
}

it("lets the account holder set up, change and remove a 子 bot, lessons included", async () => {
  const h = await fixture();
  expect((await h.post({ name: "运维", persona: "谨慎" })).body).toEqual({ message: "task_agent_config_required" });
  expect((await h.post({ name: "运维", duty: "服务器上的运维", tools: ["computer_exec"], computer: "nope" })).body).toEqual({
    message: "task_agent_computer_unknown",
  });
  const created = await h.post({ name: "运维", duty: "服务器上的运维", persona: "谨慎", tools: ["computer_exec"], computer: COMPUTER });
  expect(created.body).toMatchObject({ name: "运维", duty: "服务器上的运维", persona: "谨慎", tools: ["computer_exec"], computer: COMPUTER, lessons: "" });
  expect(created.body).not.toHaveProperty("sessions");
  // No tools named: it has them all.
  expect((await h.post({ name: "运维", tools: [] })).body).toMatchObject({ tools: [] });
  await h.post({ name: "运维", tools: ["computer_exec"] });
  // Only the named fields change; the lessons are the bot's own file, which the holder may correct.
  expect((await h.post({ name: "运维", lessons: "改配置前先备份。" })).body).toMatchObject({ persona: "谨慎", lessons: "改配置前先备份。" });
  // Lessons have no length cap, as the bot writes them.
  const long = "备份。".repeat(3000);
  expect((await h.post({ name: "运维", lessons: long })).body).toMatchObject({ lessons: long });
  await h.post({ name: "运维", lessons: "改配置前先备份。" });
  expect((await h.post({ name: "运维", computer: null })).body).not.toHaveProperty("computer");
  expect((await h.post({ name: "运维", shared: true })).body).toMatchObject({ shared: true });
  expect((await h.post({ name: "运维", shared: "yes" })).status).toBe(400);
  expect((await h.post({ name: "运维", shared: false })).body).not.toHaveProperty("shared");
  expect((await h.post({ name: "运维", temperature: 0.3 })).body).toMatchObject({ temperature: 0.3 });
  expect((await h.post({ name: "运维", temperature: 2.1 })).status).toBe(400);
  expect((await h.post({ name: "运维", temperature: null })).body).not.toHaveProperty("temperature");
  // A duty has no length limit: a whole handover goes in.
  const handover = "服务器上的运维\n" + "- 交接：这一步照原样做\n".repeat(5_000);
  expect((await h.post({ name: "运维", duty: handover })).body).toMatchObject({ duty: handover.trim() });
  expect(await h.tasks.memory.read("运维")).toBe("改配置前先备份。");
  expect((await h.post({ name: "运维", remove: true })).body).toEqual({ removed: true });
  expect(await h.tasks.agents.list()).toEqual([]);
  expect(await h.tasks.memory.read("运维")).toBe("");
});

// User, 2026-12-29: the page shows bots at work, not files: a post beside the name, and what each is at.
it("shows a 子 bot's post and what it is at, or did last", async () => {
  const h = await fixture();
  expect((await h.post({ name: "ops", title: " 服务器运维 ", duty: "服务器" })).body).toMatchObject({ name: "ops", title: "服务器运维" });
  expect((await h.post({ name: "ops", title: "长".repeat(21) })).status).toBe(400);
  const shown = async () =>
    ((await h.topics.get("agents")!.get({ role: "owner" } as never)) as { items: { name: string; work?: { title: string; status: string } }[] }).items.find(
      (item) => item.name === "ops",
    )!;
  expect(await shown()).not.toHaveProperty("work");
  const make = async (key: string, status: string, extra: Record<string, unknown> = {}) => {
    const { record } = await h.tasks.store.create({
      key,
      channel: "web",
      session: "s.jsonl",
      kind: "task",
      instruction: `${key}\n细节`,
      agent: "ops",
      ...extra,
    });
    await h.tasks.store.update(record.id, (row) => {
      row.status = status as never;
    });
  };
  await make("查磁盘", "running");
  await make("换证书", "failed");
  // What is under way comes before what ended later, and a word said in a group is no work.
  await make("在吗", "running", { group: "g1" });
  expect((await shown()).work).toMatchObject({ title: "查磁盘", status: "running" });
  // The main bot reads the post too: the account holder may call the bot by it.
  const status = (h.tasks.plugin({ channel: "web", session: "s.jsonl" }).tools as AgentTool[]).find((tool) => tool.name === "task_status")!;
  expect(await status.execute({}, { toolCallId: "c", messages: [] } as never)).toMatchObject({ agents: [{ name: "ops", title: "服务器运维" }] });
  expect((await h.post({ name: "ops", title: "" })).body).not.toHaveProperty("title");
});

it("hands a bot work from its card, in the open private chat's name and on this login", async () => {
  const h = await fixture();
  const TASKS = "/yesimbot/api/v1/agents/tasks";
  await h.post({ name: "ops", duty: "服务器" });
  const work = { name: "ops", text: " 查磁盘 ", clientId: "11111111-1111-4111-8111-111111111111" };
  for (const body of [{}, { ...work, text: " " }, { ...work, clientId: "x" }, { ...work, session: "x" }, { ...work, extra: 1 }])
    expect(await h.post(body, TASKS)).toMatchObject({ status: 400, body: { message: "invalid_agent_request" } });
  const { status, body } = await h.post(work, TASKS);
  expect(status).toBe(200);
  expect(await h.tasks.store.get((body as { id: string }).id)).toMatchObject({
    agent: "ops",
    instruction: "查磁盘",
    channel: "web",
    byOwner: true,
    source: { actorIds: ["webui"], messageIds: [work.clientId] },
  });
  expect(h.authenticate).toHaveBeenCalledWith("", expect.any(Function));
  expect(await h.post({ ...work, name: "gone" }, TASKS)).toMatchObject({ status: 404, body: { message: "task_agent_unknown" } });
  h.current.session = { role: "member" };
  expect((await h.post(work, TASKS)).status).toBe(403);
});

it("refuses malformed requests and anyone but the account holder", async () => {
  const h = await fixture();
  for (const body of [{}, { name: "" }, { name: "a", tools: [1] }, { name: "a", duty: "b", tools: ["x"], extra: 1 }, { name: "a", remove: false }])
    expect(await h.post(body)).toMatchObject({ status: 400, body: { message: "invalid_agent_request" } });
  h.current.session = { role: "member" };
  expect(await h.post({ name: "a", duty: "b", tools: ["x"] })).toMatchObject({ status: 403, body: { message: "owner_required" } });
  expect(await h.tasks.agents.list()).toEqual([]);
});

it("keeps the account holder's groups and what was said in each", async () => {
  const h = await fixture();
  const GROUPS = "/yesimbot/api/v1/agents/groups";
  for (const body of [
    { action: "create", title: "", members: [] },
    { action: "create", title: "运维群" },
    { action: "update", id: "x", title: "y" },
    { action: "create", title: "运维群", members: [], foldLong: "no" },
    { action: "say", text: "hi" },
  ])
    expect(await h.post(body, GROUPS)).toMatchObject({ status: 400, body: { message: "invalid_group_request" } });
  const made = (await h.post({ action: "create", title: "运维群", members: ["运维", "巡检", "运维"] }, GROUPS)).body as { ok: boolean; id: string };
  expect(made.ok).toBe(true);
  const [group] = ((await h.topics.get("agents")!.get({ role: "owner" } as never)) as { groups: { id: string; title: string; members: string[] }[] }).groups;
  expect(group).toMatchObject({ id: made.id, title: "运维群", members: ["主 Bot", "运维", "巡检"], createdAt: 1000 });
  // Long messages fold unless the group turns it off.
  expect(group).not.toHaveProperty("foldLong");
  expect((await h.post({ action: "update", id: made.id, foldLong: false }, GROUPS)).body).toEqual({ ok: true });
  const groupsNow = async () => ((await h.topics.get("agents")!.get({ role: "owner" } as never)) as { groups: { foldLong?: boolean; title: string }[] }).groups;
  expect((await groupsNow())[0]).toMatchObject({ foldLong: false, title: "运维群" });
  const changes = "执行过的改动（不是只读的命令和文件写入，共 1 项）：\n- writeFile path=nodes.json → 完成";
  const say = (id: string, from: "owner" | "agent", text: string) => h.tasks.groupLog.append(id, { agent: "运维", from, text, taskId: "t1" });
  await say(group!.id, "owner", "切到新节点");
  await say("another", "owner", "别的群里的话");
  await say(group!.id, "agent", `已切好\n${changes}`);
  const said = {
    conversation: { platform: "web", channel: group!.id, session: "", id: group!.id },
    typing: false,
    messages: [
      { role: "user", text: "@运维 切到新节点" },
      { role: "bot", sender: "运维", text: "已切好", lists: [{ name: "执行过的改动.txt", text: changes }] },
    ],
  };
  expect((await h.get(`${GROUPS}/messages`, { id: group!.id })).body).toMatchObject(said);
  expect(await h.get(`${GROUPS}/messages`, { id: "nope" })).toMatchObject({ status: 404 });
  expect((await h.post({ action: "update", id: group!.id, members: ["巡检"] }, GROUPS)).body).toEqual({ ok: true });
  // What was said stays when a member leaves, and goes with the group.
  expect((await h.get(`${GROUPS}/messages`, { id: group!.id })).body).toMatchObject(said);
  h.schedules.list.mockResolvedValue([
    { id: "ours", revision: "r1", groupId: group!.id },
    { id: "private", revision: "r2" },
    { id: "theirs", revision: "r3", groupId: "another" },
  ]);
  expect((await h.post({ action: "remove", id: group!.id }, GROUPS)).body).toEqual({ ok: true });
  expect(await h.tasks.groupLog.read(group!.id, 10)).toEqual([]);
  expect(await h.tasks.groupLog.read("another", 10)).toHaveLength(1);
  // Its schedules go with it, and only its.
  expect(h.schedules.delete.mock.calls).toEqual([["ours", "r1"]]);
  h.current.session = { role: "member" };
  expect(await h.post({ action: "create", title: "x", members: [] }, GROUPS)).toMatchObject({ status: 403 });
});

it("hands the account holder's word to the members named with @, or to every one", async () => {
  const h = await fixture();
  const groups = "/yesimbot/api/v1/agents/groups";
  for (const name of ["运维", "运维二组"]) await h.post({ name, duty: "服务器", tools: ["bash"] });
  const { id } = (await h.post({ action: "create", title: "机房", members: ["运维", "运维二组", "走了的"] }, groups)).body as { id: string };
  const clientId = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  for (const body of [
    { conversation: id, text: " ", clientId: clientId(0) },
    { conversation: "nope", text: "在吗", clientId: clientId(0) },
    { conversation: id, text: "在吗", clientId: "x" },
    { conversation: id, text: "在吗", clientId: clientId(0), extra: 1 },
  ])
    expect(await h.post(body, `${groups}/messages`)).toMatchObject({ status: 400, body: { message: "invalid_group_request" } });
  expect(h.authenticate).not.toHaveBeenCalled();
  const topic = h.topics.get("groups")!;
  const activity = async () => (await topic.get({ role: "owner" } as never)) as Record<string, { said: number; replying: string[] }>;
  expect(topic.authorize({ role: "member" } as never)).toBe(false);
  expect(await activity()).toEqual({ [id]: { said: 0, replying: [] } });
  const heard = vi.fn();
  topic.subscribe(heard);
  const first = { conversation: id, text: "@运维二组 查一下磁盘", clientId: clientId(1) };
  expect((await h.post(first, `${groups}/messages`)).body).toEqual({ messageId: clientId(1) });
  // The page hears of it, and what the bots do for it rests on this login.
  expect(heard).toHaveBeenCalled();
  expect((await activity())[id]!.said).toBeGreaterThan(0);
  expect(h.authenticate).toHaveBeenCalledOnce();
  // A repeat whose answer was lost is accepted and says nothing twice.
  expect((await h.post(first, `${groups}/messages`)).body).toEqual({ messageId: clientId(1) });
  const { messages } = (await h.get(`${groups}/messages`, { id })).body as { messages: { id: string; role: string; text: string }[] };
  expect(messages.filter((message) => message.role === "user")).toMatchObject([{ id: clientId(1), text: "@运维二组 查一下磁盘" }]);
  expect(await h.tasks.store.list("web")).toMatchObject([{ agent: "运维二组", group: id, kind: "task", instruction: "@运维二组 查一下磁盘" }]);
  expect((await h.post({ conversation: id, text: "@运维 在吗", clientId: clientId(2) }, `${groups}/messages`)).body).toEqual({ messageId: clientId(2) });
  expect((await h.tasks.store.list("web")).map((task) => task.agent).sort()).toEqual(["运维", "运维二组"]);
  await h.tasks.stop();
});

it("keeps a picture for a 子 bot, and drops it with the bot", async () => {
  const h = await fixture();
  const AVATAR = "/yesimbot/api/v1/agents/avatar";
  await h.post({ name: "运维", duty: "服务器上的运维", tools: ["computer_exec"] });
  const png = PNG;
  expect(await h.post(new Uint8Array(Buffer.from("not a picture")), AVATAR, { name: "运维" })).toMatchObject({
    status: 400,
    body: { message: "invalid_avatar" },
  });
  expect(await h.post(new Uint8Array(png), AVATAR, { name: "没有的" })).toMatchObject({ status: 400 });
  const saved = (await h.post(new Uint8Array(png), AVATAR, { name: "运维" })).body as { avatar?: string };
  expect(saved.avatar).toMatch(/^[a-f0-9]{16}$/);
  const read = await h.get(AVATAR, { name: "运维" });
  expect(read).toMatchObject({ status: 200, type: "image/png" });
  expect(Buffer.compare(read.body as Buffer, png)).toBe(0);
  // A character takes the picture's place.
  expect((await h.post({ name: "运维", look: "cat-green" })).body).toMatchObject({ look: "cat-green" });
  expect(await h.get(AVATAR, { name: "运维" })).toMatchObject({ status: 404 });
  expect(await h.post({ name: "运维", look: "cat-red" })).toMatchObject({ status: 400 });
  await h.post(new Uint8Array(png), AVATAR, { name: "运维" });
  await h.post({ name: "运维", remove: true });
  expect(await h.get(AVATAR, { name: "运维" })).toMatchObject({ status: 404 });
  // The main bot gives one a picture of the conversation as it makes it.
  const configure = (h.tasks.plugin({ channel: "web", session: "s.jsonl" }).tools as AgentTool[]).find((tool) => tool.name === "task_agent")!;
  expect(
    await configure.execute({ name: "巡检", duty: "巡检", tools: ["bash"], avatar: "asset://png" }, { toolCallId: "c", messages: [] } as never),
  ).toMatchObject({ name: "巡检", avatar: true });
  const worn = await h.get(AVATAR, { name: "巡检" });
  expect(worn).toMatchObject({ status: 200, type: "image/png" });
  expect(Buffer.compare(worn.body as Buffer, png)).toBe(0);
});

// User, 2026-12-02: the main bot has the same three files; AGENTS.md is how it works.
it("keeps the main bot's AGENTS.md and shows the bot's own rewrite", async () => {
  const f = await fixture();
  const route = "/yesimbot/api/v1/agents/files";
  const shown = async () => ((await f.topics.get("agents")!.get({ role: "owner" } as never)) as { instructions: string }).instructions;
  expect(await shown()).toBe("");
  expect((await f.post({ agents: "# 分工\n- 运维的事交给运维 Bot" }, route)).status).toBe(200);
  expect(await shown()).toBe("# 分工\n- 运维的事交给运维 Bot");
  // AGENTS.md has no length limit: a whole handover goes in.
  const handover = "# 交接\n" + "- 这一步照原样做\n".repeat(20_000);
  expect((await f.post({ agents: handover }, route)).status).toBe(200);
  expect(await shown()).toBe(handover.trim());
  expect((await f.post({ agents: "# 分工\n- 运维的事交给运维 Bot" }, route)).status).toBe(200);
  expect((await f.post({ agents: "a", extra: 1 }, route)).status).toBe(400);
  f.current.session = { role: "member" };
  expect((await f.post({ agents: "member" }, route)).status).not.toBe(200);
  expect(await shown()).toBe("# 分工\n- 运维的事交给运维 Bot");
});

// User, 2026-12-20: an MCP server is given to a 子 bot whole, with the tools it adds later.
it("offers each MCP server whole among the tools a 子 bot can be given", async () => {
  const f = await fixture();
  const { tools } = (await f.topics.get("agents")!.get({ role: "owner" } as never)) as { tools: string[] };
  expect(tools.at(-1)).toBe("poe2brain-*");
  expect(tools).not.toContain("poe2brain-poe2_status");
});

// User, 2026-12-02: 普通 bots have the main bot's files; the console shows both kinds and writes a 普通 bot's AGENTS.md.
// User, 2026-12-04: what its tasks learned is the 经验 section there, no MEMORY.md of its own.
it("shows the 普通 bots before the 子 bots and writes their files", async () => {
  const f = await fixture();
  const route = "/yesimbot/api/v1/agents/files";
  await f.post({ name: "运维", duty: "服务器上的运维", tools: ["computer_exec"] });
  const cards = { rin: "凛", aoi: "葵" };
  for (const [id, name] of Object.entries(cards)) await createRoleCard(f.path, id, { ...blankRoleCardText(name), identity: `${name}的身份`, pictures: {} });
  const saved = vi.fn(async () => {});
  f.tasks.useCharacters({
    main: "rin",
    list: async () => Object.entries(cards).map(([id, name]) => ({ id, name, about: `${name}的身份`, soul: `# 身份\n${name}的身份` })),
    create: vi.fn(),
    write: vi.fn(),
    remove: vi.fn(),
    picture: vi.fn(),
    saved,
    folder: (id) => join(f.path, id),
  });
  expect((await f.post({ character: "aoi", agents: "话少\n\n## 经验\n\n面板在 8080。" }, route)).status).toBe(200);
  expect((await f.post({ character: "aoi", lessons: "面板在 8080。" }, route)).status).toBe(400);
  expect(await f.instructions.lessons("aoi")).toBe("面板在 8080。");
  expect((await f.post({ character: "nobody", agents: "x" }, route)).status).toBe(400);
  expect((await f.post({ character: "aoi" }, route)).status).toBe(400);
  const { items } = (await f.topics.get("agents")!.get({ role: "owner" } as never)) as { items: object[] };
  expect(items).toMatchObject([
    { name: "凛", character: "rin", main: true, duty: "凛的身份", instructions: "" },
    { name: "葵", character: "aoi", instructions: "话少\n\n## 经验\n\n面板在 8080。" },
    { name: "运维", tools: ["computer_exec"] },
  ]);
  expect(items[1]).not.toHaveProperty("main");
  expect(items[1]).not.toHaveProperty("lessons");
  expect((await f.post({ name: "葵", duty: "x", tools: ["bash"] })).body).toEqual({ message: "task_agent_name_taken" });
  await f.saved("rin");
  expect(saved).toHaveBeenCalledWith("rin");
});

// User, 2026-12-18: a bot's sessions show in its window, where the account holder renames or archives them (never deletes).
it("shows each bot's sessions with their rounds, renames them, and archives them without deleting anything", async () => {
  const f = await fixture();
  const route = "/yesimbot/api/v1/agents/sessions";
  await f.post({ name: "运维", duty: "服务器上的运维", tools: ["computer_exec"] });
  const done = await f.tasks.threads.create("运维", "服务器巡检");
  const busy = await f.tasks.threads.create("运维", "部署监控", "g1");
  const round = (key: string, thread: string, status: "succeeded" | "running") =>
    f.tasks.store
      .create({ channel: "web", session: "s.jsonl", kind: "task", key, agent: "运维", instruction: `${key}\n细节`, thread })
      .then(({ record }) => f.tasks.store.update(record.id, (row) => void (row.status = status)));
  await round("看磁盘", done.id, "succeeded");
  await round("清日志", done.id, "succeeded");
  await round("装 komari", busy.id, "running");
  const shown = async () =>
    ((await f.topics.get("agents")!.get({ role: "owner" } as never)) as { items: { name: string; sessions?: unknown[] }[] }).items.find(
      (item) => item.name === "运维",
    )!.sessions;
  expect(await shown()).toEqual([
    expect.objectContaining({
      id: busy.id,
      title: "部署监控",
      group: "g1",
      busy: true,
      rounds: [expect.objectContaining({ title: "装 komari", status: "running" })],
    }),
    expect.objectContaining({
      id: done.id,
      title: "服务器巡检",
      busy: false,
      rounds: [expect.objectContaining({ title: "看磁盘" }), expect.objectContaining({ title: "清日志" })],
    }),
  ]);
  expect((await f.post({ id: done.id, title: "日常巡检" }, route)).body).toEqual({ id: done.id, title: "日常巡检" });
  // Archiving deletes nothing: the session stays, marked, with its rounds.
  expect((await f.post({ id: done.id, archived: true }, route)).body).toEqual({ id: done.id, archived: true });
  // Renaming and archiving are no work in it: it keeps its place.
  expect(await shown()).toEqual([
    expect.objectContaining({ title: "部署监控" }),
    expect.objectContaining({ title: "日常巡检", archived: true, rounds: [expect.anything(), expect.anything()] }),
  ]);
  expect((await f.post({ id: done.id, archived: false }, route)).body).toEqual({ id: done.id, archived: false });
  expect((await shown())![1]).not.toHaveProperty("archived");
  expect(await f.post({ id: "33333333-3333-4333-8333-333333333333", title: "x" }, route)).toMatchObject({
    status: 404,
    body: { message: "task_session_unknown" },
  });
  for (const bad of [
    { id: busy.id },
    { id: busy.id, title: "x", archived: true },
    { id: busy.id, archived: "yes" },
    { id: busy.id, remove: true },
    { id: "nope", title: "x" },
    { id: busy.id, title: "x".repeat(41) },
  ])
    expect((await f.post(bad, route)).status).toBe(400);
  f.current.session = { role: "member" };
  expect((await f.post({ id: busy.id, title: "member" }, route)).status).not.toBe(200);
});

it("counts a member as answering from when it is woken until it speaks or gets to work in this run", () => {
  expect(answering({ status: "queued", startedAt: 100, workedAt: 200 })).toBe(true);
  expect(answering({ status: "running", startedAt: 100 })).toBe(true);
  // What it said or did in an earlier run does not count.
  expect(answering({ status: "running", startedAt: 100, saidAt: 90, workedAt: 50 })).toBe(true);
  expect(answering({ status: "running", startedAt: 100, saidAt: 120 })).toBe(false);
  expect(answering({ status: "running", startedAt: 100, workedAt: 130 })).toBe(false);
  expect(answering({ status: "succeeded", startedAt: 100 })).toBe(false);
});
