import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { compileScript, compileTemplate, parse } from "@vue/compiler-sfc";
import { renderToString } from "@vue/server-renderer";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import * as vue from "vue";

import { ApiError, type api } from "../web/src/lib/api";
import * as modelThinking from "../web/src/lib/model-thinking";
import * as pluginConfig from "../web/src/lib/plugin-config";
import * as autosave from "../web/src/state/autosave";
import * as fields from "../web/src/state/config-fields";
import { createContextPolicyEditor } from "../web/src/state/context-policy";
import { ui } from "./fixtures/ui";
import { createDraft } from "./legacy-draft-fixture";

interface Row {
  path: string[];
  label: string;
  help: string;
}
interface Bindings {
  busy: vue.ComputedRef<boolean>;
  visibleSections: vue.ComputedRef<{ title: string; requires?: string; rows: Row[] }[]>;
  policy: ReturnType<typeof createContextPolicyEditor>;
  editor: ReturnType<typeof fields.createConfigFieldsEditor>;
  value(path: readonly string[]): unknown;
  choice(path: readonly string[]): string;
  setFlag(row: Row, enabled: boolean): void;
  setText(row: Row, text: string): void;
  setUnlimited(row: Row, unlimited: boolean): void;
  setNumber(row: Row, event: Event): void;
  retryPolicy(): Promise<boolean | void> | undefined;
}

const wrapper = (tag: string) =>
  vue.defineComponent({
    setup:
      (_, { slots }) =>
      () =>
        vue.h(tag, slots.default?.()),
  });
const dialog = {
  Dialog: vue.defineComponent({
    props: { open: Boolean },
    setup:
      (props, { slots }) =>
      () =>
        props.open ? vue.h(vue.Teleport, { to: "body" }, slots.default?.()) : null,
  }),
  DialogContent: wrapper("dialog"),
  DialogTitle: wrapper("h2"),
  DialogHeader: wrapper("header"),
};

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

async function harness(role: "owner" | "member" = "owner", part: "speaking" | "runtime" = "speaking", options: { writable?: boolean; locked?: boolean } = {}) {
  const unmount: (() => void)[] = [];
  const plugins = vue.reactive({ writable: options.writable ?? true, tree: [{ name: "yesimbot", path: "yesimbot:core", locked: options.locked }] });
  const config = { imageInput: true, session: { archive: { maxKB: 1024 } }, untouched: "keep" };
  const policy = { magicContext: {}, archive: { maxKB: 5120 } };
  const request = vi.fn(async (path: string, body?: { session?: typeof policy; config?: typeof config }) => {
    if (path === "/yesimbot/admin/context-policy") return { revision: "policy", policy: { session: body?.session ?? policy } };
    if (path.includes("/schema?"))
      return {
        schema: {
          type: "object",
          dict: {
            imageInput: { type: "boolean" },
            videoInput: { type: "boolean" },
            pacing: { type: "object", dict: { charactersPerSecond: { type: "number" }, maxTotalDelayMs: { type: "number" } } },
            customInnerThought: { type: "boolean" },
            modelRetries: { type: "number" },
            resourceReadTimeout: { type: "number" },
            inboundImages: { type: "number" },
            inboundMediaMiB: { type: "number" },
            heartbeat: { type: "object", dict: { thinkingLevel: { type: "union", meta: { default: "low" } }, temperature: { type: "number" } } },
            groupRelays: { type: "union", list: [{ type: "number" }, { type: "const", value: null }], meta: { default: 20 } },
            tasks: { type: "object", dict: { maxMinutes: { type: "number" }, maxRunning: { type: "number" } } },
          },
        },
      };
    return { revision: "child", config };
  });
  const storage = new Map<string, string>();
  const confirm = vi.fn(async () => true),
    toast = vi.fn();
  const { descriptor } = parse(readFileSync(new URL("../web/src/pages/BotBehavior.vue", import.meta.url), "utf8"));
  const module = { exports: {} as { default: { setup: (...args: unknown[]) => Bindings } } };
  const script = compileScript(descriptor, { id: "behavior" });
  const transpile = (source: string) =>
    ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext } }).outputText;
  runInNewContext(transpile(script.content), {
    module,
    exports: module.exports,
    require: (name: string) =>
      ({
        vue: { ...vue, onUnmounted: (fn: () => void) => unmount.push(fn) },
        "../context": {
          useSession: () => ({ state: { role, username: role, features: { accounts: role === "owner" } } }),
          useLive: () => ({
            use: () => ({
              state: { data: plugins },
              release() {},
            }),
          }),
        },
        "../lib/api": { api: request },
        "../lib/dialog": { confirmDiscard: confirm },
        "../lib/editor-guard": { trackEditor() {} },
        "../lib/drafts": {
          createDraft: (key: string, version: number) =>
            createDraft(key, version, {
              getItem: (key) => storage.get(key) ?? null,
              setItem: (key, value) => void storage.set(key, value),
              removeItem: (key) => void storage.delete(key),
            }),
        },
        "../lib/model-thinking": modelThinking,
        "../lib/plugin-config": pluginConfig,
        "../lib/toast": {
          toast,
          toastNotices() {},
          toastErrors(source: vue.WatchSource<string>, clear: () => void) {
            vue.watch(source, (error) => error && clear());
          },
        },
        "../shell/TopicFeedback.vue": { default: vue.defineComponent({ setup: () => () => null }) },
        "../components/ui/dialog": dialog,
        "../components/PickerMenu.vue": { default: vue.defineComponent({ setup: () => () => null }) },
        "../state/config-fields": {
          ...fields,
          createConfigFieldsEditor: (keys: readonly string[], options: Parameters<typeof fields.createConfigFieldsEditor>[1]) =>
            fields.createConfigFieldsEditor(keys, { ...options, request: request as typeof api }),
        },
        "../state/autosave": autosave,
        "../state/context-policy": { createContextPolicyEditor: () => createContextPolicyEditor(request as never) },
      })[name] ?? ui(name),
  });
  const template = compileTemplate({
    source: descriptor.template!.content,
    filename: "BotBehavior.vue",
    id: "behavior",
    compilerOptions: { bindingMetadata: script.bindings },
  });
  expect(template.errors).toEqual([]);
  const renderModule = { exports: {} as { render: (...args: unknown[]) => vue.VNode } };
  runInNewContext(transpile(template.code), { module: renderModule, exports: renderModule.exports, require: () => vue });
  const props = vue.reactive({ part });
  const scope = vue.effectScope();
  const state = scope.run(() => module.exports.default.setup(props, { expose() {} }))!;
  const dispose = () => {
    unmount.forEach((fn) => fn());
    scope.stop();
  };
  cleanups.push(dispose);
  await vi.waitFor(() => expect(state.busy.value).toBe(false));
  const row = (path: string) => state.visibleSections.value.flatMap((section) => section.rows).find((item) => item.path.join(".") === path)!;
  const writes = () => request.mock.calls.filter((call) => call[1]);
  return {
    row,
    writes,
    state,
    request,
    config,
    plugins,
    confirm,
    toast,
    dispose,
    async render() {
      const context: { teleports?: Record<string, string> } = {};
      const app = vue.createSSRApp({ render: () => renderModule.exports.render({}, [], props, vue.proxyRefs(state as object)) });
      app.component("RouterLink", wrapper("a"));
      const list = await renderToString(app, context);
      return { list, dialog: context.teleports?.body ?? "" };
    },
  };
}

it("saves a change at once and offers 撤销, which restores what it replaced", async () => {
  const h = await harness("owner", "speaking");
  h.state.setFlag(h.row("customInnerThought"), true);
  await vi.waitFor(() => expect(h.writes()).toHaveLength(1));
  await vi.waitFor(() => expect(h.state.busy.value).toBe(false));
  expect(h.writes()[0][0]).toBe("/yesimbot/api/v1/plugins/update");
  expect(h.writes()[0][1]!.config).toEqual({ ...h.config, customInnerThought: true });
  expect(h.state.editor.dirty.value).toBe(false);
  const [text, tone, , action] = h.toast.mock.calls.at(-1)!;
  expect([text, tone, action.label]).toEqual(["已保存：记录内部判断", "ok", "撤销"]);
  action.run();
  await vi.waitFor(() => expect(h.writes()).toHaveLength(2));
  await vi.waitFor(() => expect(h.state.busy.value).toBe(false));
  expect(h.writes()[1][1]!.config).toEqual(h.config);
  // Undoing offers no second undo.
  expect(h.toast.mock.calls.at(-1)).toEqual(["已撤销：记录内部判断", "ok", undefined, undefined]);
});

it("sets how often bots wake each other in a group in one field: its default like every other, cleared for no limit", async () => {
  const h = await harness("owner", "runtime");
  const field = (value: string) => ({ target: { value, checkValidity: () => true } }) as never;
  // Unset, it shows its default the way every other number does.
  expect(h.state.shown(["groupRelays"])).toBe("");
  expect((await h.render()).list).toContain('placeholder="默认 20"');
  h.state.setNumber(h.row("groupRelays"), field("8"));
  await vi.waitFor(() => expect(h.writes()).toHaveLength(1));
  await vi.waitFor(() => expect(h.state.busy.value).toBe(false));
  expect(h.writes()[0][1]!.config).toEqual({ ...h.config, groupRelays: 8 });
  h.state.setNumber(h.row("groupRelays"), field(""));
  await vi.waitFor(() => expect(h.writes()).toHaveLength(2));
  await vi.waitFor(() => expect(h.state.busy.value).toBe(false));
  expect(h.writes()[1][1]!.config).toEqual({ ...h.config, groupRelays: null });
  // No second control says the same thing.
  expect((await h.render()).list.match(/不限/g)).toHaveLength(1);
});

it("shows how much heartbeats think by default, and keeps a choice to follow the model", async () => {
  const h = await harness("owner", "runtime");
  expect(h.state.choice(["heartbeat", "thinkingLevel"])).toBe("low");
  h.state.setText(h.row("heartbeat.thinkingLevel"), "");
  await vi.waitFor(() => expect(h.writes()).toHaveLength(1));
  await vi.waitFor(() => expect(h.state.busy.value).toBe(false));
  expect(h.writes()[0][1]!.config).toEqual({ ...h.config, heartbeat: { thinkingLevel: "" } });
  expect(h.state.choice(["heartbeat", "thinkingLevel"])).toBe("");
});

it("keeps a heartbeat's temperature as typed, and cleared it follows the model", async () => {
  const h = await harness("owner", "runtime");
  const type = (value: string) => h.state.setNumber(h.row("heartbeat.temperature"), { target: { value, checkValidity: () => true } } as never);
  type("0.7");
  await vi.waitFor(() => expect(h.writes()).toHaveLength(1));
  await vi.waitFor(() => expect(h.state.busy.value).toBe(false));
  expect(h.writes()[0][1]!.config).toEqual({ ...h.config, heartbeat: { temperature: 0.7 } });
  type("");
  await vi.waitFor(() => expect(h.writes()).toHaveLength(2));
  expect(h.writes()[1][1]!.config).not.toHaveProperty("heartbeat.temperature");
});

it("saves the owner's long-conversation settings to the shared policy, never to the bot", async () => {
  const h = await harness("owner", "runtime");
  expect(h.state.visibleSections.value.filter((s) => s.requires === "session")).toHaveLength(2);
  h.state.setNumber(h.row("session.magicContext.triggerTokens"), { target: { value: "50000", checkValidity: () => true } } as never);
  await vi.waitFor(() => expect(h.writes()).toHaveLength(1));
  expect(h.writes()[0][0]).toBe("/yesimbot/admin/context-policy");
  expect(h.writes()[0][1]!.session!.magicContext).toEqual({ triggerTokens: 50000 });
  expect(h.writes()[0][1]!.session!.archive.maxKB).toBe(5120);
});

it("does not load administrator settings or expose long-conversation controls to a member", async () => {
  const h = await harness("member", "runtime");
  expect(h.request.mock.calls.some((call) => call[0].includes("/admin/"))).toBe(false);
  expect(h.state.visibleSections.value.filter((section) => section.requires === "session")).toEqual([]);
  expect(h.state.blocks.value.map((block) => block.title)).toEqual(["后台 bot", "定时任务和心跳", "长期记忆", "输入和网络", "Bot 群聊"]);
});

it("shows each part where it belongs: 对话 how replies go out, 系统 › 运行 how it runs", async () => {
  const speaking = await harness("owner", "speaking");
  expect(speaking.state.blocks.value.map((block) => block.title)).toEqual(["发送节奏"]);
  // How it talks never touches the shared long-conversation policy.
  expect(speaking.request.mock.calls.some(([path]) => path === "/yesimbot/admin/context-policy")).toBe(false);
  speaking.dispose();
  const runtime = await harness("owner", "runtime");
  expect(runtime.state.blocks.value.map((block) => block.title)).toEqual(["上下文", "后台 bot", "定时任务和心跳", "长期记忆", "输入和网络", "Bot 群聊"]);
  const rows = (title: string) =>
    runtime.state.blocks.value.find((block) => block.title === title)!.sections.flatMap((section) => section.rows.map((row) => row.path.join(".")));
  expect(rows("后台 bot")).toEqual([
    "session.backgroundCompaction.reserveTokens",
    "session.backgroundCompaction.recentPercent",
    "session.backgroundCompaction.idleMinutes",
    "session.backgroundCompaction.idlePercent",
    "session.backgroundCompaction.lessonsMergeChars",
    "tasks.maxMinutes",
    "tasks.scheduleMinutes",
    "tasks.maxContinuations",
    "tasks.maxRunning",
    "tasks.maxSubagents",
    "tasks.lookupSteps",
    "tasks.lookupSeconds",
    "tasks.codingSkipPermissions",
  ]);
  expect(rows("定时任务和心跳")).toEqual([
    "timeZone",
    "schedules.minCronIntervalMinutes",
    "schedules.maxEnabledSchedules",
    "schedules.thinkingLevel",
    "heartbeat.thinkingLevel",
    "heartbeat.temperature",
    "heartbeat.quietStart",
    "heartbeat.quietEnd",
    "heartbeat.dailyNotices",
    "heartbeat.cooldownMinutes",
  ]);
  // Two sections in one card both render.
  const view = (await runtime.render()).list;
  for (const path of ["session.backgroundCompaction.reserveTokens", "tasks.maxRunning"]) expect(view).toContain(runtime.row(path).label);
  // Session files still split in the background, but the size is no longer a setting on the page; the stored value is kept.
  expect(rows("上下文")).not.toContain("session.archive.maxKB");
  expect(runtime.state.value(["session", "archive", "maxKB"])).toBe(5120);
  expect(runtime.state.visibleSections.value.some((section) => section.rows.some((row) => row.path[0] === "replyReview"))).toBe(false);
  // A task setting is the bot's own config; a session setting is the shared policy.
  runtime.state.setNumber(runtime.row("tasks.maxRunning"), { target: { value: "6", checkValidity: () => true } } as never);
  await vi.waitFor(() => expect(runtime.writes()).toHaveLength(1));
  expect(runtime.writes()[0][0]).toBe("/yesimbot/api/v1/plugins/update");
  expect(runtime.writes()[0][1]!.config).toEqual({ ...runtime.config, tasks: { maxRunning: 6 } });
});

it("shows its controls in place: no dialog, no save bar, no guidance text", async () => {
  const h = await harness("owner", "runtime");
  const view = await h.render();
  for (const label of ["图片输入", "视频输入", "单条消息图片上限", "单条消息附件总量", "模型请求重试", "资源下载超时"]) expect(view.list).toContain(label);
  // What a setting does is behind its question mark, never on the page.
  const rows = h.state.visibleSections.value.flatMap((section) => section.rows).filter((row) => view.list.includes(`>${row.label}<`));
  expect(rows.length).toBeGreaterThan(5);
  for (const row of rows) {
    expect(view.list).toContain(`aria-label="${row.label}的说明"`);
    expect(view.list).not.toContain(row.help);
  }
  expect(view.list).not.toMatch(/<(dialog|small|footer|details)[\s>]/);
  expect(view.dialog).toBe("");
});

it("rereads the saved copy when a save fails, so the form never shows a value that was not kept", async () => {
  const h = await harness("owner", "runtime");
  h.request.mockRejectedValueOnce(new ApiError(400, "invalid_config"));
  h.state.setFlag(h.row("imageInput"), false);
  await vi.waitFor(() => expect(h.state.busy.value).toBe(false));
  await vi.waitFor(() => expect(h.state.value(["imageInput"])).toBe(true));
  expect(h.state.editor.dirty.value).toBe(false);
  expect(h.toast.mock.calls.some(([text]) => String(text).startsWith("已保存"))).toBe(false);
});

it.each([{ writable: false }, { locked: true }])("does not mutate or save read-only behavior settings: %j", async (options) => {
  const h = await harness("owner", "runtime", options);
  h.state.setFlag(h.row("imageInput"), false);
  await vue.nextTick();
  expect(h.state.value(["imageInput"])).toBe(true);
  expect(h.writes()).toHaveLength(0);
});

it("uses the renamed core path after an external enable or disable without rereading", async () => {
  const h = await harness("owner", "runtime");
  h.request.mockClear();
  h.plugins.tree[0].path = "~yesimbot:core";
  await vue.nextTick();
  expect(h.request).not.toHaveBeenCalled();
  expect(h.state.editor.state.path).toBe("~yesimbot:core");
  h.state.setFlag(h.row("imageInput"), false);
  await vi.waitFor(() => expect(h.writes()).toHaveLength(1));
  expect(h.writes()[0][1]).toMatchObject({ path: "~yesimbot:core" });
});

it("shows a change made while saving at once and sends everything made meanwhile in one save", async () => {
  const h = await harness("owner", "runtime");
  const original = h.request.getMockImplementation()!;
  let release!: () => void;
  h.request.mockImplementationOnce(
    (path, body) =>
      new Promise((resolve) => {
        release = () => resolve(original(path, body));
      }),
  );
  h.state.setFlag(h.row("imageInput"), false);
  await vi.waitFor(() => expect(h.writes()).toHaveLength(1));
  // Not blocked: the card keeps taking changes and shows them before they are saved.
  h.state.setFlag(h.row("videoInput"), true);
  h.state.setFlag(h.row("imageInput"), true);
  expect(h.state.busy.value).toBe(false);
  expect(h.state.value(["videoInput"])).toBe(true);
  expect(h.state.value(["imageInput"])).toBe(true);
  release();
  await vi.waitFor(() => expect(h.writes()).toHaveLength(2));
  await vi.waitFor(() => expect(h.toast).toHaveBeenCalledTimes(2));
  expect(h.writes()[1][1]!.config).toMatchObject({ imageInput: true, videoInput: true });
  expect(h.toast.mock.calls.map((call) => call[0])).toEqual(["已保存：图片输入", "已保存：视频输入、图片输入"]);
});
