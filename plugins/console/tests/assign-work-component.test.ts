import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { compileScript, parse } from "@vue/compiler-sfc";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import * as vue from "vue";

import { ApiError } from "../web/src/lib/api";
import { ui } from "./fixtures/ui";

interface Bindings {
  text: vue.Ref<string>;
  session: vue.Ref<string>;
  send(): Promise<void>;
}

it("sends the same work again under its ID, and changed work under a new one", async () => {
  const api = vi.fn(async (_path: string, _body: { text: string; clientId: string }): Promise<unknown> => ({ id: "task" }));
  let made = 0;
  const { descriptor } = parse(readFileSync(new URL("../web/src/components/AssignWork.vue", import.meta.url), "utf8"));
  const module = { exports: {} as { default: { setup: (...args: unknown[]) => Bindings } } };
  const { outputText } = ts.transpileModule(compileScript(descriptor, { id: "assign-work" }).content, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext },
  });
  runInNewContext(outputText, {
    module,
    exports: module.exports,
    require: (name: string) =>
      ({
        vue: { ...vue, useId: () => "form" },
        "../lib/api": { api, ApiError },
        "../lib/toast": { toast: vi.fn() },
        "../state/web-chat": { newClientId: () => `id-${++made}` },
        "./PickerMenu.vue": { default: {} },
        "./SubBotAvatar.vue": { default: {} },
      })[name] ?? ui(name),
  });
  const props = vue.reactive<{ bot?: { name: string } }>({ bot: { name: "ops" } });
  const scope = vue.effectScope();
  const state = scope.run(() => module.exports.default.setup(props, { expose() {}, emit() {} }))!;
  const ids = () => api.mock.calls.map(([, body]) => body.clientId);
  api.mockRejectedValue(new Error("timeout"));
  state.text.value = "查磁盘";
  await state.send();
  await state.send();
  expect(ids()).toEqual(["id-1", "id-1"]);
  state.text.value = "查内存";
  await state.send();
  state.session.value = "s1";
  await state.send();
  expect(ids()).toEqual(["id-1", "id-1", "id-2", "id-3"]);
  // Handed to the bot anew, the same words are new work.
  props.bot = undefined;
  await vue.nextTick();
  props.bot = { name: "ops" };
  await vue.nextTick();
  state.text.value = "查磁盘";
  await state.send();
  expect(ids().at(-1)).toBe("id-4");
  scope.stop();
});
