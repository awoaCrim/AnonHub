import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { compileScript, parse } from "@vue/compiler-sfc";
import * as roleCards from "@yesimbot/contracts/role-cards";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import * as vue from "vue";

import { api as realApi, ApiError } from "../web/src/lib/api";
import * as summary from "../web/src/lib/document-summary";
import * as pluginConfig from "../web/src/lib/plugin-config";
import { cardPictureUrl, createRoleEditor } from "../web/src/state/role-editor";
import { ui } from "./fixtures/ui";

/** Runs a component's script with the given imports; `expose` is what its parent could call. */
function setup<T>(file: string, imports: Record<string, unknown>, props: object = {}) {
  const { descriptor } = parse(readFileSync(new URL(`../web/src/components/${file}`, import.meta.url), "utf8"));
  const module = { exports: {} as { default: { setup: (props: unknown, context: unknown) => T } } };
  runInNewContext(
    ts.transpileModule(compileScript(descriptor, { id: file }).content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext } })
      .outputText,
    {
      module,
      exports: module.exports,
      URLSearchParams,
      require: (name: string) => imports[name] ?? ui(name) ?? (name.endsWith(".vue") ? { default: {} } : {}),
    },
  );
  const emit = vi.fn(),
    toast = vi.fn();
  imports["../lib/toast"] = { toast, toastErrors() {} };
  const scope = vue.effectScope();
  const state = scope.run(() => module.exports.default.setup(vue.reactive(props), { expose() {}, emit }))!;
  return { state, emit, dispose: () => scope.stop() };
}

interface MemoryBindings {
  items: vue.Ref<{ id: string; text: string; revision: number }[]>;
  drafts: Record<string, string>;
  loaded: vue.Ref<boolean>;
  error: vue.Ref<string>;
  save(): Promise<boolean>;
  reset(): void;
  remove(item: unknown): Promise<void>;
  opened: vue.Ref<string>;
  conversations: vue.ComputedRef<{ channel: string; topics: { name: string }[] }[]>;
  shown: vue.ComputedRef<{ name: string; entries: { id: string }[] } | undefined>;
}

const memory = (id: string, text: string, revision = 1) => ({ id, channel: "c", topic: "t", text, revision, updatedAt: 0 });

function memoryFile(api: ReturnType<typeof vi.fn>) {
  return setup<MemoryBindings>("MemoryFile.vue", {
    vue: { ...vue, onBeforeUnmount() {} },
    "../lib/api": { api, ApiError },
    "../lib/dialog": { confirmDialog: vi.fn(async () => true) },
    "../lib/document-summary": summary,
    "../lib/format": { formatTime: () => "刚刚" },
    "../lib/toast": { toast() {}, toastErrors() {} },
    "../lib/use-conversation-names": { useConversationNames: () => () => "对话" },
  });
}

it("reads every memory and saves only the changed ones", async () => {
  const api = vi.fn(async (_url: string, body?: Record<string, unknown>): Promise<unknown> => {
    if (body) return memory(body.id as string, body.text as string, 2);
    return { memories: [memory("a", "甲"), memory("b", "乙")] };
  });
  const h = memoryFile(api);
  await vi.waitFor(() => expect(h.state.loaded.value).toBe(true));
  expect(h.state.items.value.map((item) => item.id)).toEqual(["a", "b"]);
  h.state.drafts.b = "乙改了";
  await vue.nextTick();
  expect(h.emit).toHaveBeenLastCalledWith("state", { dirty: true });
  expect(await h.state.save()).toBe(true);
  const writes = api.mock.calls.filter(([, body]) => body);
  expect(writes).toEqual([["/yesimbot/api/v1/memory", { action: "update", id: "b", revision: 1, text: "乙改了" }]]);
  await vue.nextTick();
  expect(h.emit).toHaveBeenLastCalledWith("state", { dirty: false });
  h.state.drafts.a = " ";
  expect(await h.state.save()).toBe(false);
  expect(h.state.error.value).toContain("不能为空");
  h.state.reset();
  expect(h.state.drafts.a).toBe("甲");
  await h.state.remove(h.state.items.value[0]);
  expect(api).toHaveBeenLastCalledWith("/yesimbot/api/v1/memory", { action: "delete", id: "a", revision: 1 });
  expect(h.state.items.value.map((item) => item.id)).toEqual(["b"]);
  h.dispose();
});

it("lists the topics by conversation, the latest changed first, and opens the one that cannot be saved", async () => {
  const row = (id: string, channel: string, topic: string, updatedAt: number) => ({ ...memory(id, id), channel, topic, updatedAt });
  const api = vi.fn(async () => ({
    memories: [row("a", "群", "旧主题", 1), row("b", "群", "新主题", 5), row("c", "私聊", "常用", 9), row("d", "群", "旧主题", 2)],
  }));
  const h = memoryFile(api);
  await vi.waitFor(() => expect(h.state.loaded.value).toBe(true));
  expect(h.state.conversations.value.map(({ channel, topics }) => [channel, topics.map((topic) => topic.name)])).toEqual([
    ["私聊", ["常用"]],
    ["群", ["新主题", "旧主题"]],
  ]);
  expect(h.state.shown.value?.name).toBe("常用");
  h.state.drafts.d = "";
  expect(await h.state.save()).toBe(false);
  expect(h.state.shown.value).toMatchObject({ name: "旧主题", entries: [{ id: "a" }, { id: "d" }] });
  h.dispose();
});

it("shows the latest copy of a memory changed elsewhere and keeps what was typed into the others", async () => {
  let rows = [memory("a", "甲"), memory("b", "乙")];
  const api = vi.fn(async (_url: string, body?: Record<string, unknown>): Promise<unknown> => {
    if (body) throw new ApiError(409, "memory_revision_conflict");
    return { memories: rows };
  });
  const h = memoryFile(api);
  await vi.waitFor(() => expect(h.state.loaded.value).toBe(true));
  h.state.drafts.a = "我改的甲";
  h.state.drafts.b = "我改的乙";
  rows = [memory("a", "别处改的甲", 2), memory("b", "乙")];
  expect(await h.state.save()).toBe(false);
  expect(h.state.drafts).toEqual({ a: "别处改的甲", b: "我改的乙" });
  expect(h.state.error.value).toContain("别处更新");
  h.dispose();
});

interface EditorBindings {
  soul: vue.Ref<string>;
  name: vue.Ref<string>;
  agents: vue.Ref<string>;
  preset: vue.Ref<string>;
  error: vue.Ref<string>;
  tabs: vue.ComputedRef<{ id: string; dirty: boolean }[]>;
  save(): Promise<void>;
  makeMain(): Promise<void>;
  remove(): Promise<void>;
}

const AINO = { name: "爱音", character: "aino", main: true, duty: "高中生", persona: "", tools: [], instructions: "先查再改", updatedAt: 0 };
const AOI = { name: "葵", character: "aoi", duty: "吉他手", persona: "", tools: [], instructions: "话少\n\n## 经验\n\n面板在 8080。", updatedAt: 0 };

/** The editor over a library of 爱音 (the main bot) and 葵, or over an empty one. */
function editor(props: { bot?: object; create?: boolean }, empty = false) {
  const entry = (id: string, name: string, identity: string) => ({
    id,
    name,
    fields: { ...roleCards.blankRoleCardText(name), identity },
    pictures: {},
    etag: "e",
  });
  let cards = empty ? [] : [entry("aino", "爱音", "高中生"), entry("aoi", "葵", "吉他手")];
  let active = empty ? "" : "aino";
  const request = vi.fn(async (path: string, body?: { id?: string; preset?: string; fields?: (typeof cards)[number]["fields"] }) => {
    let selected = new URLSearchParams(path.split("?")[1] ?? "").get("id") ?? body?.id ?? active;
    if (path.endsWith("/create")) {
      selected = "made";
      cards = [...cards, { ...entry("made", "模板角色", ""), ...(body!.fields ? { name: body!.fields.name, fields: structuredClone(body!.fields) } : {}) }];
      active ||= "made";
    }
    if (path.endsWith("/switch")) active = body!.id!;
    if (path.endsWith("/remove")) cards = cards.filter((card) => card.id !== body!.id);
    return structuredClone({
      revision: "r",
      active,
      cards,
      selected: cards.find((card) => card.id === selected),
      presets: [{ id: "anon", name: "模板角色" }],
    });
  });
  const view = createRoleEditor(request as unknown as typeof realApi);
  const api = vi.fn(async () => ({ ok: true }));
  const topics: Record<string, unknown> = {
    plugins: vue.reactive({ data: { revision: "r", writable: true, tree: [{ name: "yesimbot", path: "role", enabled: true }] } }),
    agents: vue.reactive({ data: { instructions: empty ? "先查再改" : "", items: empty ? [] : [AINO, AOI, { name: "运维" }] } }),
  };
  const h = setup<EditorBindings>(
    "CharacterEditor.vue",
    {
      vue: { ...vue, onBeforeUnmount() {} },
      "@yesimbot/contracts/role-cards": roleCards,
      "../lib/api": { api },
      "../lib/dialog": { confirmDialog: vi.fn(async () => true) },
      "../lib/plugin-config": pluginConfig,
      "../lib/toast": { toast() {}, toastErrors() {} },
      "../lib/use-topic": { useTopic: (name: string) => topics[name] },
      "../shell/bot-identity": { injectBotIdentity: () => vue.ref({ name: "AnonHub" }) },
      "../state/role-editor": { createRoleEditor: () => view, cardPictureUrl },
    },
    { open: true, ...props },
  );
  const writes = () => request.mock.calls.filter(([, body]) => body).map(([path, body]) => ({ ...body, path: path.split("/").at(-1) }));
  return { ...h, writes, api, view };
}

const FILES = "/yesimbot/api/v1/agents/files";
const dirty = (h: ReturnType<typeof editor>) => h.state.tabs.value.filter((tab) => tab.dirty).map((tab) => tab.id);

it("opens the main bot's card and AGENTS.md as files and writes only what changed", async () => {
  const h = editor({ bot: AINO });
  await vi.waitFor(() => expect(h.state.soul.value).toContain("高中生"));
  expect(h.state.agents.value).toBe("先查再改");
  expect(dirty(h)).toEqual([]);
  h.state.agents.value = "先备份再改";
  expect(dirty(h)).toEqual(["agents"]);
  await h.state.save();
  expect(h.api.mock.calls).toEqual([[FILES, { character: "aino", agents: "先备份再改" }]]);
  expect(h.writes()).toEqual([]);
  h.state.soul.value = h.state.soul.value.replace("高中生", "大学生");
  await h.state.save();
  expect(h.writes()).toMatchObject([{ path: "save", id: "aino", fields: { name: "爱音", identity: "大学生" } }]);
  expect(h.emit).toHaveBeenCalledWith("close");
  h.dispose();
});

it("makes the first card from SOUL.md when the bot has none, and takes its AGENTS.md along", async () => {
  const h = editor({}, true);
  await vi.waitFor(() => expect(h.view.state.snapshot).toBeTruthy());
  await vi.waitFor(() => expect(h.view.state.loading).toBe(false));
  expect(h.state.name.value).toBe("AnonHub");
  expect(h.state.agents.value).toBe("先查再改");
  expect(dirty(h)).toEqual([]);
  h.state.soul.value = "# 身份\n新角色";
  await h.state.save();
  expect(h.writes()).toMatchObject([{ path: "create", fields: { name: "AnonHub", identity: "新角色" } }]);
  expect(h.api.mock.calls).toEqual([[FILES, { character: "made", agents: "先查再改" }]]);
  expect(h.emit).toHaveBeenCalledWith("close");
  h.dispose();
});

// A new snapshot of the same bot (its sessions, the lessons it rewrote) once reset the window to its first page and
// threw away what was being edited (2026-12-18, found archiving a session).
it("keeps a 子 bot's window on its page, and its edits, when a new snapshot of the same bot arrives", async () => {
  const bot = { name: "运维", duty: "服务器", persona: "", tools: [], lessons: "", updatedAt: 0 };
  const props = vue.reactive({ open: true, bot, names: [], tools: [], models: [], computers: [] });
  const h = setup<{ tab: vue.Ref<string>; draft: vue.Ref<{ persona: string }> }>(
    "SubBotEditor.vue",
    {
      vue: { ...vue, onBeforeUnmount() {} },
      "@yesimbot/contracts/role-cards": roleCards,
      "../lib/api": { api: vi.fn(), ApiError },
      "../lib/dialog": { confirmDialog: vi.fn() },
      "../lib/devices": { isComputerDevice: () => true },
      "../lib/toast": { toast() {}, toastErrors() {} },
    },
    props,
  );
  h.state.tab.value = "lessons";
  h.state.draft.value.persona = "谨慎";
  props.bot = { ...bot, sessions: [] } as typeof bot;
  await vue.nextTick();
  expect(h.state.tab.value).toBe("lessons");
  expect(h.state.draft.value.persona).toBe("谨慎");
  props.bot = { ...bot, name: "资料" };
  await vue.nextTick();
  expect(h.state.tab.value).toBe("duty");
  h.dispose();
});

// Its computer went with every save of 配置, so one that was removed since refused a new post as well (2026-12-29).
it("saves a 子 bot's post without its computer, which did not change", async () => {
  const bot = { name: "ops", duty: "服务器", persona: "", tools: ["bash"], computer: "gone", lessons: "", updatedAt: 0 };
  const api = vi.fn(async () => ({}));
  const h = setup<{ title: vue.WritableComputedRef<string>; save(): Promise<void> }>(
    "SubBotEditor.vue",
    {
      vue: { ...vue, onBeforeUnmount() {} },
      "@yesimbot/contracts/role-cards": roleCards,
      "../lib/api": { api, ApiError },
      "../lib/dialog": { confirmDialog: vi.fn() },
      "../lib/devices": { isComputerDevice: () => true },
      "../lib/toast": { toast() {}, toastErrors() {} },
    },
    vue.reactive({ open: true, bot, names: [], tools: [], models: [], computers: [] }),
  );
  h.state.title.value = "服务器运维";
  await h.state.save();
  expect(api.mock.calls).toEqual([["/yesimbot/api/v1/agents", { name: "ops", title: "服务器运维", tools: ["bash"] }]]);
  h.dispose();
});

it("says what a new 子 bot still lacks and opens where that is set, and reads the temperature only when saving", async () => {
  const api = vi.fn(async () => ({}));
  const said: string[] = [];
  const h = setup<{
    tab: vue.Ref<string>;
    draft: vue.Ref<{ name: string; duty: string; model?: string }>;
    temperature: vue.Ref<string>;
    save(): Promise<void>;
  }>(
    "SubBotEditor.vue",
    {
      vue: { ...vue, onBeforeUnmount() {} },
      "@yesimbot/contracts/role-cards": roleCards,
      "../lib/api": { api, ApiError },
      "../lib/dialog": { confirmDialog: vi.fn() },
      "../lib/devices": { isComputerDevice: () => true },
      "../lib/toast": { toast() {}, toastErrors: (error: vue.Ref<string>) => vue.watch(error, (text) => text && said.push(text), { flush: "sync" }) },
    },
    vue.reactive({ open: true, names: [], tools: [], models: ["a:x", "a:y"], computers: [] }),
  );
  const press = async () => {
    await h.state.save();
    return [said.at(-1), h.state.tab.value];
  };
  expect(h.state.tab.value).toBe("duty");
  expect(await press()).toEqual(["还没有写名字。", "duty"]);
  h.state.draft.value.name = "ops";
  expect(await press()).toEqual(["还没有写职责。", "duty"]);
  h.state.draft.value.duty = "服务器";
  expect(await press()).toEqual(["还没有选择默认模型。", "config"]);
  h.state.draft.value.model = "a:x";
  h.state.temperature.value = "3";
  expect(await press()).toEqual(["温度须在 0 到 2 之间。", "config"]);
  expect(api).not.toHaveBeenCalled();
  // Half typed, it stays as typed.
  h.state.temperature.value = "0.";
  await vue.nextTick();
  expect(h.state.temperature.value).toBe("0.");
  h.state.temperature.value = "0.7";
  await h.state.save();
  expect(api).toHaveBeenCalledWith("/yesimbot/api/v1/agents", { name: "ops", duty: "服务器", tools: [], model: "a:x", temperature: 0.7 });
  h.dispose();
});

// User, 2026-12-02: a 普通 bot has the main bot's fields and can be made the main bot.
it("edits another 普通 bot's files, makes it the main bot and removes it", async () => {
  const h = editor({ bot: AOI });
  await vi.waitFor(() => expect(h.state.soul.value).toContain("吉他手"));
  // No MEMORY.md of its own: what its tasks learned is the 经验 section of its AGENTS.md. Its sessions are on its own page.
  expect(h.state.tabs.value.map((item) => item.id)).toEqual(["persona", "agents", "config"]);
  expect(h.state.agents.value).toBe("话少\n\n## 经验\n\n面板在 8080。");
  h.state.agents.value = "话少\n\n## 经验\n\n面板在 9090。";
  expect(dirty(h)).toEqual(["agents"]);
  await h.state.save();
  expect(h.api.mock.calls).toEqual([[FILES, { character: "aoi", agents: "话少\n\n## 经验\n\n面板在 9090。" }]]);
  h.state.name.value = "爱音";
  await h.state.save();
  expect(h.state.error.value).toBe("已经有这个名字的 Bot。");
  await h.state.makeMain();
  await h.state.remove();
  expect(h.writes()).toMatchObject([
    { path: "switch", id: "aoi" },
    { path: "remove", id: "aoi" },
  ]);
  h.dispose();
});

it("makes a new 普通 bot, blank or from a template", async () => {
  const h = editor({ create: true });
  await vi.waitFor(() => expect(h.view.state.loading).toBe(false));
  expect([h.state.name.value, dirty(h), h.state.tabs.value.map((tab) => tab.id)]).toEqual(["", [], ["persona", "agents", "config"]]);
  h.state.name.value = "运维";
  await h.state.save();
  expect(h.state.error.value).toBe("已经有这个名字的 Bot。");
  h.state.name.value = "小编";
  h.state.soul.value = "# 身份\n编辑";
  h.state.agents.value = "先列提纲";
  await h.state.save();
  expect(h.writes()).toMatchObject([{ path: "create", fields: { name: "小编", identity: "编辑" } }]);
  expect(h.api.mock.calls).toEqual([[FILES, { character: "made", agents: "先列提纲" }]]);
  h.dispose();
  const other = editor({ create: true });
  await vi.waitFor(() => expect(other.view.state.loading).toBe(false));
  other.state.preset.value = "anon";
  expect(other.state.tabs.value.map((tab) => tab.id)).toEqual(["config"]);
  await other.state.save();
  expect(other.writes()).toMatchObject([{ path: "create", preset: "anon" }]);
  expect(other.emit).toHaveBeenCalledWith("close");
  other.dispose();
});
