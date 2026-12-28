import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { compileScript, compileTemplate, parse } from "@vue/compiler-sfc";
import { renderToString } from "@vue/server-renderer";
import { PLATFORMS } from "@yesimbot/contracts/platforms";
import * as reicon from "reicon-vue";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import * as vue from "vue";

import * as pluginConfig from "../web/src/lib/plugin-config";
import * as fields from "../web/src/state/config-fields";
import { ui } from "./fixtures/ui";

interface Bindings {
  editor: ReturnType<typeof fields.createConfigFieldsEditor>;
  toggle(): Promise<void>;
}

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

async function harness() {
  const unmount: (() => void)[] = [];
  const config = { selfId: "10001", token: { $secret: true } };
  const request = vi.fn(async () => ({ config: structuredClone(config), revision: "r0" }));
  const api = vi.fn(async () => ({ path: "adapter-onebot:q" }));
  const toast = vi.fn();
  const props = vue.reactive({
    platform: PLATFORMS.find((item) => item.id === "onebot")!,
    entries: [{ path: "adapter-onebot:q", key: "q", name: "adapter-onebot", label: "", enabled: true, group: false, status: "active" }],
    adapters: [],
    writable: true,
  });
  const { descriptor } = parse(readFileSync(new URL("../web/src/components/PlatformAccount.vue", import.meta.url), "utf8"));
  const script = compileScript(descriptor, { id: "platform-account" });
  const transpile = (source: string) =>
    ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext } }).outputText;
  const module = { exports: {} as { default: { setup: (...args: unknown[]) => Bindings } } };
  runInNewContext(transpile(script.content), {
    module,
    exports: module.exports,
    require: (name: string) =>
      ({
        vue: { ...vue, onBeforeUnmount: (fn: () => void) => unmount.push(fn) },
        "reicon-vue": reicon,
        "../lib/api": { api },
        "../lib/dialog": { confirmDialog: async () => true },
        "../lib/plugin-config": pluginConfig,
        "../lib/toast": { toast, toastErrors() {} },
        "../pages/platforms-model": { ADAPTER_STATE: {}, platformTone: () => "idle" },
        "../state/config-fields": {
          createConfigFieldsEditor: (keys: string[]) => fields.createConfigFieldsEditor(keys, { request: request as unknown as typeof api }),
        },
        "./PickerMenu.vue": { default: {} },
      })[name] ?? ui(name),
  });
  const template = compileTemplate({
    source: descriptor.template!.content,
    filename: "PlatformAccount.vue",
    id: "platform-account",
    compilerOptions: { bindingMetadata: script.bindings },
  });
  expect(template.errors).toEqual([]);
  const renderModule = { exports: {} as { render: (...args: unknown[]) => vue.VNode } };
  runInNewContext(transpile(template.code), { module: renderModule, exports: renderModule.exports, require: () => vue });
  const scope = vue.effectScope();
  const state = scope.run(() => module.exports.default.setup(props, { expose() {}, emit() {} }))!;
  cleanups.push(() => {
    unmount.forEach((fn) => fn());
    scope.stop();
  });
  await vi.waitFor(() => expect(state.editor.state.config).toBeDefined());
  return {
    state,
    api,
    toast,
    render: () => renderToString(vue.createSSRApp({ render: () => renderModule.exports.render({}, [], props, vue.proxyRefs(state as object)) })),
  };
}

it("turns the connection off with the config's revision", async () => {
  const h = await harness();
  await h.state.toggle();
  expect(h.api).toHaveBeenCalledWith("/yesimbot/api/v1/plugins/enabled", { path: "adapter-onebot:q", revision: "r0", enabled: false });
  expect(h.toast).toHaveBeenCalledWith("连接已停用");
});

it("shows the account and its connection switch, without editable fields", async () => {
  const h = await harness();
  const html = await h.render();
  expect(html).toContain("10001");
  expect(html).toContain("连接");
  expect(html).not.toContain("账号设置");
  expect(html).not.toMatch(/<input|<textarea|保存|放弃/);
});
