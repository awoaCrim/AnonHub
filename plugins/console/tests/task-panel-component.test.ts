import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { compileScript, parse } from "@vue/compiler-sfc";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import * as vue from "vue";

import * as taskStatus from "../web/src/lib/task-status";
import { ui } from "./fixtures/ui";

function load(file: string, requires: Record<string, unknown>, props: unknown) {
  const { descriptor } = parse(readFileSync(new URL(`../web/src/components/${file}`, import.meta.url), "utf8"));
  const module = { exports: {} as { default: { setup: (props: unknown, context: unknown) => Record<string, unknown> } } };
  runInNewContext(ts.transpileModule(compileScript(descriptor, { id: file }).content, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    module,
    exports: module.exports,
    AbortController,
    require: (name: string) => requires[name] ?? ui(name) ?? (name.endsWith(".vue") ? { default: {} } : {}),
  });
  return module.exports.default.setup(props, { expose() {}, emit() {} }) as Record<string, vue.Ref<unknown> & vue.ComputedRef<unknown>>;
}

it("sorts background tasks newest first inside each group", () => {
  const task = (id: string, status: string, updatedAt: number) => ({ id, instruction: id, channel: "c", session: "s", status, updatedAt });
  const topic = vue.reactive({
    data: {
      items: [task("old", "succeeded", 1), task("new", "failed", 9), task("mid", "cancelled", 5), task("run-a", "running", 2), task("run-b", "queued", 7)],
    },
    failed: false,
    unavailable: false,
  });
  const scope = vue.effectScope();
  const state = scope.run(() =>
    load(
      "TaskPanel.vue",
      {
        vue: { ...vue, onBeforeUnmount() {} },
        "../lib/use-topic": { useTopic: () => topic },
        "../lib/api": { api: vi.fn(), ApiError: class {} },
        "../lib/editor-guard": { trackEditor() {} },
        "../lib/task-status": taskStatus,
        "../lib/use-conversation-names": { useConversationNames: () => (scope: { channelId: string }) => `群 ${scope.channelId}` },
        "../lib/dialog": { confirmDiscard: vi.fn() },
      },
      vue.reactive({ conversation: { channel: "c", session: "s" } }),
    ),
  )!;
  const groups = state.groups!.value as Array<{ label: string; items: Array<{ id: string }> }>;
  expect(groups.find((group) => group.label === "已结束")!.items.map((item) => item.id)).toEqual(["new", "mid", "old"]);
  expect(groups.find((group) => group.label === "正在工作")!.items.map((item) => item.id)).toEqual(["run-b", "run-a"]);
  scope.stop();
});

it("opens a task without steps on what it was asked to do, and keeps that tab one click away", async () => {
  const topic = vue.reactive({
    data: { items: [{ id: "t", instruction: "第一件事", delegation: "后续：第二件事", channel: "c", session: "s", status: "running", updatedAt: 1 }] },
    failed: false,
    unavailable: false,
  });
  const api = vi.fn(async () => ({ steps: [], total: 0 }));
  const scope = vue.effectScope();
  const state = scope.run(() =>
    load(
      "TaskPanel.vue",
      {
        vue: { ...vue, onBeforeUnmount() {} },
        "../lib/use-topic": { useTopic: () => topic },
        "../lib/api": { api, ApiError: class {} },
        "../lib/editor-guard": { trackEditor() {} },
        "../lib/task-status": taskStatus,
        "../lib/use-conversation-names": { useConversationNames: () => (scope: { channelId: string }) => `群 ${scope.channelId}` },
      },
      vue.reactive({ conversation: { channel: "c", session: "s" } }),
    ),
  )!;
  (state.openTask as unknown as (task: unknown) => void)(topic.data.items[0]);
  expect(state.delegationShown!.value).toBe(true);
  state.tab!.value = "call-1";
  expect(state.delegationShown!.value).toBe(false);
  (state.pick as unknown as (id: string) => void)(state.DELEGATION as unknown as string);
  expect(state.delegationShown!.value).toBe(true);
  scope.stop();
});

it("shows every conversation's tasks beside a conversation, naming those from another one", () => {
  const task = (id: string, channel: string, extra: Record<string, unknown> = {}) => ({
    id,
    instruction: id,
    channel,
    session: "s",
    status: "running",
    updatedAt: 1,
    ...extra,
  });
  const topic = vue.reactive({
    data: {
      items: [
        task("here", "c", { scope: { type: "direct", platform: "web", channelId: "c" } }),
        task("old-session", "c", { session: "earlier" }),
        task("poe", "guild-onebot-1", { scope: { type: "guild", platform: "onebot", channelId: "1", guildId: "1" } }),
      ],
    },
    failed: false,
    unavailable: false,
  });
  const scope = vue.effectScope();
  const state = scope.run(() =>
    load(
      "TaskPanel.vue",
      {
        vue: { ...vue, onBeforeUnmount() {} },
        "../lib/use-topic": { useTopic: () => topic },
        "../lib/api": { api: vi.fn(), ApiError: class {} },
        "../lib/editor-guard": { trackEditor() {} },
        "../lib/task-status": taskStatus,
        "../lib/use-conversation-names": { useConversationNames: () => (scope: { channelId: string }) => `群 ${scope.channelId}` },
        "../lib/dialog": { confirmDiscard: vi.fn() },
      },
      vue.reactive({ conversation: { channel: "c", session: "s" } }),
    ),
  )!;
  expect((state.scoped!.value as Array<{ id: string }>).map((item) => item.id)).toEqual(["here", "old-session", "poe"]);
  const elsewhere = state.elsewhere as unknown as (task: unknown) => boolean;
  const items = topic.data.items;
  expect(items.map((item) => elsewhere(item))).toEqual([false, false, true]);
  expect((state.conversationOf as unknown as (scope: { channelId: string }) => string)(items[2]!.scope as { channelId: string })).toBe("群 1");
  scope.stop();
});

// User, 2026-12-29: a bot's own page shows its work, wherever that came from.
it("shows one bot's work on its page, and the main bot's own on the main bot's", () => {
  const task = (id: string, agent?: string) => ({
    id,
    instruction: id,
    channel: "guild-onebot-1",
    session: "s",
    status: "running",
    updatedAt: 1,
    scope: { type: "guild", platform: "onebot", channelId: "1" },
    ...(agent ? { agent } : {}),
  });
  const topic = vue.reactive({ data: { items: [task("disk", "运维"), task("own"), task("post", "外联")] }, failed: false, unavailable: false });
  const shown = (agent: string) => {
    const scope = vue.effectScope();
    const state = scope.run(() =>
      load(
        "TaskPanel.vue",
        {
          vue: { ...vue, onBeforeUnmount() {} },
          "../lib/use-topic": { useTopic: () => topic },
          "../lib/api": { api: vi.fn(), ApiError: class {} },
          "../lib/editor-guard": { trackEditor() {} },
          "../lib/task-status": taskStatus,
          "../lib/use-conversation-names": { useConversationNames: () => () => "" },
        },
        vue.reactive({ agent }),
      ),
    )!;
    const items = state.scoped!.value as Array<{ id: string }>;
    const named = (state.elsewhere as unknown as (task: unknown) => boolean)(items[0]);
    scope.stop();
    return [items.map((item) => item.id), named];
  };
  expect(shown("运维")).toEqual([["disk"], true]);
  expect(shown("")).toEqual([["own"], true]);
});
