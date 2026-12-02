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
import * as soul from "../web/src/lib/soul";
import { cardPictureUrl, createRoleEditor } from "../web/src/state/role-editor";
import { ui } from "./fixtures/ui";

/** Runs a component's script with the given imports; `expose` is what its parent could call. */
function setup<T>(file: string, imports: Record<string, unknown>, props: object = {}) {
  const { descriptor } = parse(readFileSync(new URL(`../web/src/components/${file}`, import.meta.url), "utf8"));
  const module = { exports: {} as { default: { setup: (props: unknown, context: unknown) => T } } };
  runInNewContext(ts.transpileModule(compileScript(descriptor, { id: file }).content, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    module,
    exports: module.exports,
    URLSearchParams,
    require: (name: string) => imports[name] ?? ui(name) ?? (name.endsWith(".vue") ? { default: {} } : {}),
  });
  const emit = vi.fn(),
    toast = vi.fn();
  imports["../lib/toast"] = { toast };
  const scope = vue.effectScope();
  const state = scope.run(() => module.exports.default.setup(vue.reactive(props), { expose() {}, emit }))!;
  return { state, emit, dispose: () => scope.stop() };
}

interface MemoryBindings {
  items: vue.Ref<{ id: string; content: string; revision: number }[]>;
  drafts: Record<string, string>;
  ranges: Record<string, string>;
  loaded: vue.Ref<boolean>;
  error: vue.Ref<string>;
  save(): Promise<boolean>;
  reset(): void;
  remove(item: unknown): Promise<void>;
}

const memory = (id: string, content: string, revision = 1) => ({ id, content, visibility: "owner", revision });

function memoryFile(api: ReturnType<typeof vi.fn>) {
  return setup<MemoryBindings>("MemoryFile.vue", {
    vue: { ...vue, onBeforeUnmount() {} },
    "../lib/api": { api, ApiError },
    "../lib/dialog": { confirmDialog: vi.fn(async () => true) },
    "../lib/document-summary": summary,
    "../lib/format": { formatTime: () => "刚刚" },
    "../lib/toast": { toast() {} },
    "@yesimbot/contracts/platforms": { platformLabel: (value: string) => value },
  });
}

it("reads every page of memories as one file and saves only the changed ones", async () => {
  const api = vi.fn(async (url: string, body?: Record<string, unknown>): Promise<unknown> => {
    if (body) return { ...memory(body.id as string, body.content as string, 2), visibility: body.visibility ?? "owner" };
    return url.includes("cursor=") ? { memories: [memory("b", "乙")] } : { memories: [memory("a", "甲")], nextCursor: "next" };
  });
  const h = memoryFile(api);
  await vi.waitFor(() => expect(h.state.loaded.value).toBe(true));
  expect(h.state.items.value.map((item) => item.id)).toEqual(["a", "b"]);
  h.state.drafts.b = "乙改了";
  h.state.ranges.b = "shared";
  await vue.nextTick();
  expect(h.emit).toHaveBeenLastCalledWith("state", { dirty: true, text: "甲\n\n乙改了" });
  expect(await h.state.save()).toBe(true);
  const writes = api.mock.calls.filter(([, body]) => body);
  expect(writes).toEqual([["/yesimbot/api/v1/memory", { action: "update", id: "b", revision: 1, content: "乙改了", visibility: "shared" }]]);
  await vue.nextTick();
  expect(h.emit).toHaveBeenLastCalledWith("state", { dirty: false, text: "甲\n\n乙改了" });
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
  tabs: vue.ComputedRef<{ id: string; dirty: boolean }[]>;
  roles: vue.ComputedRef<{ value: string }[]>;
  save(): Promise<void>;
}

function editor(active: string) {
  const fields = { ...roleCards.blankRoleCardText("爱音"), identity: "高中生" };
  let cards = active ? [{ id: active, name: fields.name, fields, pictures: {}, etag: "e" }] : [];
  let current = active;
  const request = vi.fn(async (path: string, body?: { fields?: typeof fields }) => {
    if (body?.fields) {
      current ||= "made";
      cards = [{ id: current, name: body.fields.name, fields: structuredClone(body.fields), pictures: {}, etag: "e2" }];
    }
    return structuredClone({ revision: "r", active: current, cards, ...(cards[0] ? { selected: cards[0] } : {}), presets: [] });
  });
  const view = createRoleEditor(request as unknown as typeof realApi);
  const api = vi.fn(async () => ({ ok: true }));
  const topics: Record<string, unknown> = {
    plugins: vue.reactive({ data: { revision: "r", writable: true, tree: [{ name: "yesimbot-roleplay", path: "role", enabled: true }] } }),
    agents: vue.reactive({ data: { instructions: "先查再改" } }),
  };
  const h = setup<EditorBindings>(
    "MainBotEditor.vue",
    {
      vue: { ...vue, onBeforeUnmount() {} },
      "@yesimbot/contracts/role-cards": roleCards,
      "../lib/api": { api },
      "../lib/dialog": { confirmDialog: vi.fn(async () => true) },
      "../lib/plugin-config": pluginConfig,
      "../lib/soul": soul,
      "../lib/toast": { toast() {} },
      "../lib/use-topic": { useTopic: (name: string) => topics[name] },
      "../shell/bot-identity": { injectBotIdentity: () => vue.ref({ name: "AnonHub" }) },
      "../state/role-editor": { createRoleEditor: () => view, cardPictureUrl },
    },
    { open: true },
  );
  return { ...h, request, api, view };
}

const dirty = (h: ReturnType<typeof editor>) => h.state.tabs.value.filter((tab) => tab.dirty).map((tab) => tab.id);

it("opens the main bot's card and AGENTS.md as files and writes only what changed", async () => {
  const h = editor("aino");
  await vi.waitFor(() => expect(h.state.soul.value).toContain("高中生"));
  expect(h.state.agents.value).toBe("先查再改");
  expect(dirty(h)).toEqual([]);
  h.state.agents.value = "先备份再改";
  expect(dirty(h)).toEqual(["agents"]);
  await h.state.save();
  expect(h.api).toHaveBeenCalledWith("/yesimbot/api/v1/agents/instructions", { text: "先备份再改" });
  expect(h.request.mock.calls.filter(([, body]) => body)).toEqual([]);
  h.state.soul.value = h.state.soul.value.replace("高中生", "大学生");
  await h.state.save();
  const [path, body] = h.request.mock.calls.filter(([, value]) => value)[0]!;
  expect(path).toBe("/yesimbot/api/v1/characters/save");
  expect(body!.fields).toMatchObject({ name: "爱音", identity: "大学生" });
  expect(h.emit).toHaveBeenCalledWith("close");
  h.dispose();
});

it("makes the first card from SOUL.md when the bot has none", async () => {
  const h = editor("");
  await vi.waitFor(() => expect(h.view.state.snapshot).toBeTruthy());
  await vi.waitFor(() => expect(h.view.state.loading).toBe(false));
  expect(h.state.name.value).toBe("AnonHub");
  expect(dirty(h)).toEqual([]);
  h.state.soul.value = "# 身份\n新角色";
  await h.state.save();
  const [path, body] = h.request.mock.calls.filter(([, value]) => value)[0]!;
  expect(path).toBe("/yesimbot/api/v1/characters/create");
  expect(body!.fields).toMatchObject({ name: "AnonHub", identity: "新角色" });
  expect(h.emit).toHaveBeenCalledWith("close");
  h.dispose();
});
