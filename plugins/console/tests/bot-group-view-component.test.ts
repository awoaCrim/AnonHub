import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { compileScript, parse } from "@vue/compiler-sfc";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import * as vue from "vue";

interface Bindings {
  draft: vue.Ref<string>;
  composer: vue.Ref<unknown>;
  choices: vue.Ref<string[]>;
  track(): void;
  mention(name: string): void;
  keydown(event: unknown): void;
  submit(): void;
}

function harness() {
  const { descriptor } = parse(readFileSync(new URL("../web/src/components/BotGroupView.vue", import.meta.url), "utf8"));
  const code = ts.transpileModule(compileScript(descriptor, { id: "group" }).content, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} as { default: { setup: (...args: unknown[]) => Bindings } } };
  const topic = vue.reactive({ data: undefined as unknown });
  const chat = { state: { snapshot: {} }, load: vi.fn(async () => {}), send: vi.fn(async () => true), dispose: vi.fn() };
  const createWebChat = vi.fn(() => chat);
  runInNewContext(code, {
    module,
    exports: module.exports,
    require: (name: string) =>
      ({
        vue: { ...vue, onBeforeUnmount: () => {} },
        "../lib/api": { api: {} },
        "../lib/use-topic": { useTopic: () => topic },
        "../state/web-chat": { createWebChat },
      })[name] ?? { default: {} },
  });
  const members = ["运维", "巡检"];
  const props = { group: { id: "g1", title: "群", members }, bots: Object.fromEntries(members.map((name) => [name, { name }])) };
  const state = module.exports.default.setup(props, { expose() {}, emit() {} });
  const field = { selectionStart: 0, focus() {}, setSelectionRange() {} };
  state.composer.value = { field: () => field };
  /** The caret may move before `draft` has the text. */
  const type = (text: string, caret = text.length) => {
    field.selectionStart = caret;
    state.track();
    state.draft.value = text;
  };
  return { state, type, topic, chat, createWebChat };
}

it("reads the group again whenever the topic says something changed", async () => {
  const { topic, chat, createWebChat } = harness();
  expect(createWebChat.mock.calls[0]).toMatchObject([
    {},
    { paths: { read: "/yesimbot/api/v1/agents/groups/messages?id=g1", send: "/yesimbot/api/v1/agents/groups/messages" } },
  ]);
  expect(chat.load).toHaveBeenCalledTimes(1);
  topic.data = { g1: { said: 1, replying: ["运维"] } };
  await vue.nextTick();
  expect(chat.load).toHaveBeenCalledTimes(2);
});

it("takes the list's keys before the text field, and leaves the others to it", () => {
  const { state, type, chat } = harness();
  const press = (key: string) => {
    const event = { key, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    state.keydown(event);
    return event.stopPropagation.mock.calls.length;
  };
  type("@");
  expect([press("ArrowDown"), press("ArrowDown"), press("a"), press("Enter")]).toEqual([1, 1, 0, 1]);
  expect(state.draft.value).toBe("@巡检 ");
  expect(press("Enter")).toBe(0);
  state.submit();
  expect(chat.send.mock.calls).toEqual([["@巡检"]]);
  expect(state.draft.value).toBe("");
});

it("lists everyone and the members while a word that starts with @ is typed, and not once it is deleted", () => {
  const { state, type } = harness();
  type("@");
  expect(state.choices.value).toEqual(["全体成员", "运维", "巡检"]);
  type("@全");
  expect(state.choices.value).toEqual(["全体成员"]);
  type("");
  expect(state.choices.value).toEqual([]);
  type("早 @巡");
  expect(state.choices.value).toEqual(["巡检"]);
  type("早 @巡 ");
  expect(state.choices.value).toEqual([]);
  // The caret stands before the @.
  type("@", 0);
  expect(state.choices.value).toEqual([]);
});

it("puts the picked member where the @ was typed and keeps what follows", () => {
  const { state, type } = harness();
  type("早 @运在吗", 4);
  expect(state.choices.value).toEqual(["运维"]);
  state.mention("运维");
  expect(state.draft.value).toBe("早 @运维 在吗");
  expect(state.choices.value).toEqual([]);
});
