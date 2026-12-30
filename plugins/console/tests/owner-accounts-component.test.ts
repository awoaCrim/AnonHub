import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { compileScript, parse } from "@vue/compiler-sfc";
import * as platforms from "@yesimbot/contracts/platforms";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import * as vue from "vue";

import { type api } from "../web/src/lib/api";
import * as pluginConfig from "../web/src/lib/plugin-config";
import * as autosave from "../web/src/state/autosave";
import * as fields from "../web/src/state/config-fields";
import { ui } from "./fixtures/ui";

interface Account {
  platform: string;
  userId: string;
}
interface Bindings {
  editor: ReturnType<typeof fields.createConfigFieldsEditor>;
  editable: vue.ComputedRef<boolean>;
  accounts: vue.ComputedRef<Account[]>;
  adding: vue.Ref<boolean>;
  draft: vue.Ref<string>;
  problem: vue.Ref<string>;
  nameOf(userId: string): string | undefined;
  open(): void;
  add(): Promise<void>;
  remove(account: Account): Promise<void>;
}

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

async function harness(options: { locked?: boolean } = {}) {
  const unmount: (() => void)[] = [];
  const config = { untouched: "preserved", ownerAccounts: [{ platform: "telegram", userId: "someone" }] };
  const request = vi.fn(async (_path: string, _body?: unknown) => ({ config, revision: "revision" }));
  const toast = vi.fn();
  const confirm = vi.fn(async (_options: { title: string }) => false);
  const plugins = vue.reactive({
    data: { writable: true, tree: [{ name: "yesimbot", path: "yesimbot:core", enabled: true, group: false, locked: options.locked }] },
  });
  const { descriptor } = parse(readFileSync(new URL("../web/src/components/OwnerAccounts.vue", import.meta.url), "utf8"));
  const script = compileScript(descriptor, { id: "owner-accounts" });
  const module = { exports: {} as { default: { setup: (...args: unknown[]) => Bindings } } };
  const { outputText } = ts.transpileModule(script.content, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ESNext } });
  runInNewContext(outputText, {
    module,
    exports: module.exports,
    structuredClone,
    require: (name: string) =>
      ({
        vue: { ...vue, onBeforeUnmount: (fn: () => void) => unmount.push(fn) },
        "@yesimbot/contracts/platforms": platforms,
        "reicon-vue": {},
        "./SuggestInput.vue": { default: {} },
        "../lib/dialog": { confirmDialog: confirm },
        "../lib/plugin-config": pluginConfig,
        "../lib/toast": { toast, toastErrors() {} },
        "../lib/use-topic": { useTopic: () => plugins },
        "../state/autosave": autosave,
        "../state/config-fields": {
          createConfigFieldsEditor: (keys: string[]) => fields.createConfigFieldsEditor(keys, { request: request as typeof api }),
        },
        "../lib/api": {
          api: async () => ({
            bots: [{ platform: "onebot", selfId: "10001", contacts: [{ channelId: "private:20002", name: "主人", direct: true }] }],
          }),
        },
      })[name] ?? ui(name),
  });
  const scope = vue.effectScope();
  const state = scope.run(() => module.exports.default.setup(vue.reactive({ platform: "onebot" }), { expose() {} }))!;
  cleanups.push(() => {
    unmount.forEach((fn) => fn());
    scope.stop();
  });
  await vi.waitFor(() => expect(state.editor.state.config).toBeDefined());
  const saved = () => request.mock.calls.flatMap(([, body]) => (body ? [(body as { config: { ownerAccounts: Account[] } }).config.ownerAccounts] : []));
  return { state, saved, toast, confirm, request };
}

it("adds an owner account of this platform, leaves the other platforms' alone and offers 撤销", async () => {
  const { state, saved, toast } = await harness();
  expect(state.accounts.value).toEqual([]);
  state.open();
  state.draft.value = " private:20002 ";
  await state.add();
  await vi.waitFor(() =>
    expect(saved()).toEqual([
      [
        { platform: "telegram", userId: "someone" },
        { platform: "onebot", userId: "20002" },
      ],
    ]),
  );
  expect(state.adding.value).toBe(false);
  expect(state.nameOf("20002")).toBe("主人");
  await vi.waitFor(() => expect(toast).toHaveBeenCalled());
  const [text, , , action] = toast.mock.calls.at(-1)!;
  expect([text, action.label]).toEqual(["已保存：主人账号", "撤销"]);
  action.run();
  await vi.waitFor(() => expect(saved().at(-1)).toEqual([{ platform: "telegram", userId: "someone" }]));
});

it("saves nothing for a number that is not one or is already listed", async () => {
  const { state, saved } = await harness();
  state.open();
  state.draft.value = "abc";
  await state.add();
  expect([state.adding.value, state.problem.value]).toEqual([true, "QQ 号不正确。"]);
  state.draft.value = "private:";
  await state.add();
  expect([state.adding.value, state.problem.value]).toEqual([true, "QQ 号不正确。"]);
  state.draft.value = "20002";
  await state.add();
  await vi.waitFor(() => expect(saved()).toHaveLength(1));
  state.open();
  state.draft.value = "20002";
  await state.add();
  expect([state.adding.value, state.problem.value]).toEqual([true, "这个账号已经在列表里了。"]);
  expect(saved()).toHaveLength(1);
});

it("asks before the last account of the platform goes, and only then", async () => {
  const { state, saved, confirm } = await harness();
  for (const [count, id] of ["20002", "30003"].entries()) {
    state.open();
    state.draft.value = id;
    await state.add();
    await vi.waitFor(() => expect(saved()).toHaveLength(count + 1));
  }
  await state.remove({ platform: "onebot", userId: "30003" });
  await vi.waitFor(() => expect(saved()).toHaveLength(3));
  expect(confirm).not.toHaveBeenCalled();
  await state.remove({ platform: "onebot", userId: "20002" });
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "移除最后一个主人账号「主人」？" }));
  expect(saved()).toHaveLength(3);
  confirm.mockResolvedValueOnce(true);
  await state.remove({ platform: "onebot", userId: "20002" });
  await vi.waitFor(() => expect(saved().at(-1)).toEqual([{ platform: "telegram", userId: "someone" }]));
});

it("cannot be edited while the core settings are locked", async () => {
  const { state } = await harness({ locked: true });
  expect(state.editable.value).toBe(false);
});

it("keeps the window and what was typed when the account was not kept", async () => {
  const { state, request } = await harness();
  state.open();
  state.draft.value = "20002";
  request.mockImplementation(async (_path, body) => {
    if (body) throw new Error("offline");
    return { config: { ownerAccounts: [] }, revision: "revision" } as never;
  });
  await state.add();
  expect([state.adding.value, state.draft.value]).toEqual([true, "20002"]);
  expect(state.accounts.value).toEqual([]);
});
