import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { compileScript, parse } from "@vue/compiler-sfc";
import ts from "typescript";
import { expect, it } from "vitest";
import * as vue from "vue";

import { ui } from "./fixtures/ui";

interface Bindings {
  draft: vue.Ref<string>;
  input: vue.Ref<unknown>;
  choices: vue.Ref<string[]>;
  track(): void;
  mention(name: string): void;
}

function harness() {
  const { descriptor } = parse(readFileSync(new URL("../web/src/components/BotGroupView.vue", import.meta.url), "utf8"));
  const code = ts.transpileModule(compileScript(descriptor, { id: "group" }).content, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} as { default: { setup: (...args: unknown[]) => Bindings } } };
  runInNewContext(code, {
    module,
    exports: module.exports,
    require: (name: string) =>
      ({
        vue: { ...vue, onBeforeUnmount: () => {} },
        "../lib/api": { api: async () => ({ messages: [] }) },
        "../lib/format": {},
      })[name] ?? (name.startsWith("./ui/") ? ui(name) : { default: {} }),
  });
  const members = ["运维", "巡检"];
  const props = { group: { id: "g1", title: "群", members }, bots: Object.fromEntries(members.map((name) => [name, { name }])), revision: 0 };
  const state = module.exports.default.setup(props, { expose() {}, emit() {} });
  const field = { selectionStart: 0, focus() {}, setSelectionRange() {} };
  state.input.value = { $el: field };
  /** As in the browser: the caret has moved and `track` runs before `draft` has the text. */
  const type = (text: string, caret = text.length) => {
    field.selectionStart = caret;
    state.track();
    state.draft.value = text;
  };
  return { state, type };
}

it("lists the members while a word that starts with @ is typed, and not once it is deleted", () => {
  const { state, type } = harness();
  type("@");
  expect(state.choices.value).toEqual(["运维", "巡检"]);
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
