import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { compileScript, parse } from "@vue/compiler-sfc";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import * as vue from "vue";

import { ApiError } from "../web/src/lib/api";
import * as scheduleRuns from "../web/src/lib/schedule-runs";
import { ui } from "./fixtures/ui";

interface Bindings {
  form: {
    title: string;
    prompt: string;
    watch: string;
    agent: string;
    groupId: string;
    delivery: "channel" | "silent";
    time: string;
    at: string;
    timeZone: string;
    purpose: "task" | "heartbeat";
  };
  agentOptions: vue.Ref<{ value: string }[]>;
  groupOptions: vue.Ref<{ value: string }[]>;
  terminal: boolean;
  error: vue.Ref<string>;
  patch(): Record<string, unknown>;
  save(): Promise<void>;
  cancel(): Promise<void>;
}

const groups = [
  { id: "g1", title: "运维群", members: ["运维"] },
  { id: "g2", title: "巡检群", members: ["巡检"] },
  { id: "g3", title: "大家", members: ["凛", "巡检"] },
];

function harness(overrides: Record<string, unknown> = {}) {
  let dispose = () => {};
  const api = vi.fn(async () => ({ ok: true }));
  const emit = vi.fn();
  const confirmDiscard = vi.fn(async () => true);
  const task = {
    id: "a",
    revision: "b".repeat(64),
    title: "早报",
    prompt: "昨天新闻",
    kind: "cron",
    cron: "0 9 * * *",
    at: null,
    timeZone: "Asia/Shanghai",
    delivery: "channel",
    state: "enabled",
    ...overrides,
  };
  const { descriptor } = parse(readFileSync(new URL("../web/src/components/ScheduleEditor.vue", import.meta.url), "utf8"));
  const code = ts.transpileModule(compileScript(descriptor, { id: "editor" }).content, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} as { default: { setup: (...args: unknown[]) => Bindings } } };
  runInNewContext(code, {
    module,
    exports: module.exports,
    require: (name: string) =>
      ({
        vue: {
          ...vue,
          onBeforeUnmount: (fn: () => void) => {
            dispose = fn;
          },
        },
        "../lib/api": { api, ApiError },
        "../lib/editor-guard": { trackEditor: () => {} },
        "../lib/toast": { toastErrors: () => {} },
        "../lib/use-topic": { useTopic: () => ({ data: { items: [{ name: "凛", main: true }, { name: "运维" }], tools: [], groups } }) },
        "../lib/dialog": { confirmDiscard },
        "../lib/schedule-runs": scheduleRuns,
        "./HelpTip.vue": { default: {} },
        "./PickerMenu.vue": { default: {} },
      })[name] ?? ui(name),
  });
  const state = module.exports.default.setup({ task }, { expose() {}, emit });
  return { state, task, api, emit, confirmDiscard, dispose: () => dispose() };
}

it("edits daily time with an exact revision and prevents repeat saves", async () => {
  const h = harness();
  h.state.form.time = "10:30";
  expect(h.state.patch()).toEqual({ kind: "cron", cron: "30 10 * * *" });
  await Promise.all([h.state.save(), h.state.save()]);
  expect(h.api).toHaveBeenCalledExactlyOnceWith("/yesimbot/api/v1/schedules/update", {
    id: "a",
    revision: h.task.revision,
    patch: { kind: "cron", cron: "30 10 * * *" },
  });
  expect(h.emit).toHaveBeenCalledWith("saved", undefined);
});

it("preserves once seconds and past rules during text edits; reads and writes times in the plan's own zone", () => {
  const h = harness({ kind: "once", at: "2030-01-01T01:00:30Z", cron: null });
  expect(h.state.form.at).toBe("2030-01-01T09:00");
  h.state.form.title = "修改标题";
  expect(h.state.patch()).toEqual({ title: "修改标题" });
  h.state.form.at = "2030-01-02T09:15";
  expect(h.state.patch()).toEqual({ title: "修改标题", kind: "once", at: "2030-01-02T01:15:00.000Z" });
  const abroad = harness({ kind: "once", at: "2030-07-01T16:00:00Z", cron: null, timeZone: "America/Los_Angeles" });
  expect(abroad.state.form.at).toBe("2030-07-01T09:00");
  abroad.state.form.at = "2030-12-01T09:00";
  expect(abroad.state.patch()).toEqual({ kind: "once", at: "2030-12-01T17:00:00.000Z" });
  const daily = harness();
  daily.state.form.timeZone = "America/Los_Angeles";
  expect(daily.state.patch()).toEqual({ timeZone: "America/Los_Angeles" });
  const past = harness({ kind: "once", at: "2020-01-01T01:00:30Z", state: "completed", cron: null });
  past.state.form.prompt = "新内容";
  expect(past.state.terminal).toBe(true);
  expect(past.state.patch()).toEqual({ prompt: "新内容" });
});

// User, 2026-12-02: a schedule can be given to a 子 bot, which runs it in the background.
it("gives a schedule to a 子 bot without sending a delivery, and gives it back", async () => {
  const given = harness();
  expect(given.state.agentOptions.value.map((option) => option.value)).toEqual(["", "运维"]);
  given.state.form.agent = "运维";
  given.state.form.delivery = "silent";
  await given.state.save();
  expect(given.api).toHaveBeenCalledWith("/yesimbot/api/v1/schedules/update", { id: "a", revision: "b".repeat(64), patch: { agent: "运维" } });
  // One whose 子 bot is gone still shows what it is set to.
  const back = harness({ agent: "旧的", delivery: "silent" });
  expect(back.state.agentOptions.value.map((option) => option.value)).toEqual(["", "运维", "旧的"]);
  back.state.form.agent = "";
  await back.state.save();
  expect(back.api).toHaveBeenCalledWith("/yesimbot/api/v1/schedules/update", { id: "a", revision: "b".repeat(64), patch: { agent: "" } });
});

it("keeps a conflicting draft until 取消, which drops it without asking, and ignores disposed success", async () => {
  const h = harness();
  h.state.form.prompt = "新内容";
  h.api.mockRejectedValueOnce(new ApiError(409, "schedule_changed"));
  await h.state.save();
  expect(h.state.error.value).toContain("任务已被修改或触发");
  expect(h.state.form.prompt).toBe("新内容");
  expect(h.emit).not.toHaveBeenCalled();
  const saving = deferred();
  h.api.mockImplementationOnce(() => saving.promise);
  const pending = h.state.save();
  await h.state.cancel();
  expect(h.emit).not.toHaveBeenCalled();
  saving.reject(new ApiError(409, "schedule_changed"));
  await pending;
  await h.state.cancel();
  expect(h.confirmDiscard).not.toHaveBeenCalled();
  expect(h.emit).toHaveBeenCalledExactlyOnceWith("cancel");
  h.emit.mockClear();
  h.api.mockImplementationOnce(async () => {
    h.dispose();
    return { ok: true };
  });
  await h.state.save();
  expect(h.emit).not.toHaveBeenCalled();
});

it("converts a QQ once task into a half-hour heartbeat without changing its content", async () => {
  const h = harness({ platform: "onebot", kind: "once", at: "2030-01-01T01:00:00Z", cron: null });
  h.state.form.purpose = "heartbeat";
  await vue.nextTick();
  expect(h.state.patch()).toEqual({ purpose: "heartbeat", kind: "cron", cron: "*/30 * * * *" });
});

it("offers the heartbeat purpose for a web direct schedule but not for a web group or other platforms", () => {
  const source = readFileSync(new URL("../web/src/components/ScheduleEditor.vue", import.meta.url), "utf8");
  expect(source).toContain("task.platform === 'onebot' || (task.platform === 'web' && task.type === 'direct')");
  const h = harness({ platform: "web", type: "direct", kind: "once", at: "2030-01-01T01:00:00Z", cron: null });
  h.state.form.purpose = "heartbeat";
  return vue.nextTick().then(() => expect(h.state.patch()).toEqual({ purpose: "heartbeat", kind: "cron", cron: "*/30 * * * *" }));
});

it("changes and clears the command a repeating task checks first, and sends none for a one-time task", async () => {
  const h = harness({ watch: { command: "price" } });
  try {
    expect(h.state.patch()).toEqual({});
    h.state.form.watch = " price --eur ";
    expect(h.state.patch()).toEqual({ watch: "price --eur" });
    h.state.form.watch = "";
    expect(h.state.patch()).toEqual({ watch: "" });
  } finally {
    h.dispose();
  }
  const once = harness({ kind: "once", at: "2030-01-01T01:00:00Z", cron: null, watch: null });
  try {
    once.state.form.watch = "price";
    expect(once.state.patch()).toEqual({});
  } finally {
    once.dispose();
  }
});

function deferred() {
  let reject!: (reason: unknown) => void;
  const promise = new Promise<never>((_resolve, fail) => (reject = fail));
  return { promise, reject };
}

it("offers the groups the bot in charge is in, and leaves a group with that bot", async () => {
  const h = harness({ platform: "web", type: "direct", agent: "运维", groupId: null });
  try {
    expect(h.state.groupOptions.value.map((option) => option.value)).toEqual(["", "g1"]);
    h.state.form.groupId = "g1";
    expect(h.state.patch()).toMatchObject({ groupId: "g1" });
    h.state.form.agent = "巡检";
    await vue.nextTick();
    expect(h.state.form.groupId).toBe("");
    expect(h.state.groupOptions.value.map((option) => option.value)).toEqual(["", "g2", "g3"]);
    h.state.form.agent = "";
    await vue.nextTick();
    expect(h.state.groupOptions.value.map((option) => option.value)).toEqual(["", "g3"]);
  } finally {
    h.dispose();
  }
});

it("names the main bot on a group's schedule, and nobody on one of the private chat", () => {
  const toGroup = harness({ platform: "web", type: "direct", agent: null, groupId: null });
  try {
    toGroup.state.form.groupId = "g3";
    expect(toGroup.state.patch()).toMatchObject({ agent: "凛", groupId: "g3" });
  } finally {
    toGroup.dispose();
  }
  const toChat = harness({ platform: "web", type: "direct", agent: "凛", groupId: "g3", delivery: "silent" });
  try {
    expect(toChat.state.form.agent).toBe("");
    expect(toChat.state.patch()).toEqual({});
    toChat.state.form.groupId = "";
    expect(toChat.state.patch()).toMatchObject({ agent: "", groupId: "" });
  } finally {
    toChat.dispose();
  }
});
