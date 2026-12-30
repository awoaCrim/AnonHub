import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createUserMessage, jsonSchema, type AgentTool } from "@yesimbot/agent-runtime";
import { builtinToolCapability } from "@yesimbot/contracts";
import { APICallError } from "ai";
import { convertArrayToReadableStream } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

import type { NoticeGate } from "../src/heartbeat/index.js";
import type { EventRecord } from "../src/messages/index.js";
import { Tasks, type TaskHost } from "../src/tasks/manager.js";
import { executionAllowed } from "../src/tasks/tool-execution.js";
import { MockLanguageModelV3 } from "./helpers/code-mode.js";
import { waitForTask } from "./helpers/wait.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const origin = { channel: "direct-onebot-bot-u", session: "s.jsonl" };

const due = {
  eventType: "schedule.due",
  platform: "onebot",
  selfId: "bot",
  timestamp: 1,
  channel: { id: "private:u", type: 1 },
  user: { id: "u" },
  text: "Schedule is due.",
  schedule: { id: "sched-1", title: "心跳", kind: "cron", scheduledFor: "2026-11-30T08:00:00.000Z" },
} as EventRecord;

function toolStream(name: string, input: unknown, id: string) {
  return {
    stream: convertArrayToReadableStream([
      { type: "stream-start" as const, warnings: [] },
      { type: "tool-call" as const, toolCallId: id, toolName: name, input: JSON.stringify(input) },
      {
        type: "finish" as const,
        finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
      },
    ]),
  };
}

/** A model request that never answers until it is aborted. */
function hanging() {
  return new MockLanguageModelV3({
    doStream: (options) =>
      new Promise((_resolve, reject) => {
        options.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  });
}

async function fixture(model: MockLanguageModelV3, host: Partial<TaskHost> = {}) {
  const path = await mkdtemp(join(tmpdir(), "yib-task-scheduled-"));
  directories.push(path);
  const notify = vi.fn<TaskHost["notify"]>(async () => "delivered");
  const overtime = vi.fn();
  const scheduled = vi.fn<NonNullable<TaskHost["scheduled"]>>(async (_event, history) => ({
    origin,
    ...(history ? { history: createUserMessage("最近的聊天记录：对方在等演唱会开票。") } : {}),
  }));
  const manager = new Tasks(path, {
    prepare: async () => ({ config: { model } }),
    notify,
    overtime,
    scheduled,
    diagnostic: vi.fn(),
    changed() {},
    ...host,
  });
  await manager.start();
  return { manager, notify, overtime, scheduled };
}

// Preview, 2026-12-20: the heartbeat failed for hours on a used-up model and nobody heard.
it("tells the conversation a schedule's run that failed, with what the model service said", async () => {
  const model = new MockLanguageModelV3({
    doStream: async () => {
      throw new APICallError({
        message: "x",
        url: "https://model.invalid/v1",
        statusCode: 403,
        requestBodyValues: {},
        isRetryable: false,
        data: { error: { message: "今天的总量已经用完了，零点后恢复" } },
      });
    },
  });
  const { manager, notify } = await fixture(model);
  try {
    const result = await manager.runScheduled(due, { title: "心跳", instruction: "定时任务「心跳」\n看一眼", key: "schedule:sched-1:failed" });
    expect(result).toMatchObject({ kind: "run", task: { kind: "schedule", status: "failed" } });
    await waitForTask(() => expect(notify).toHaveBeenCalledTimes(1));
    const told = notify.mock.calls[0]![0];
    expect(told).toMatchObject({ kind: "schedule", status: "failed" });
    expect(told.result).toContain("模型服务的说明：今天的总量已经用完了，零点后恢复");
  } finally {
    await manager.stop();
  }
});

// User, 2026-12-02: a schedule can be given to a 子 bot.
it("runs a schedule given to a 子 bot as that 子 bot, and as a plain schedule task once it is gone", async () => {
  const prompts: string[] = [];
  let learned = false;
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      if (prompts.at(-1)!.includes("你是子 bot") && !learned) {
        learned = true;
        return toolStream("task_lessons", { text: "先看面板。" }, `l${prompts.length}`);
      }
      return toolStream("task_report", { status: "succeeded", result: "节点都在线。", notify: false }, `r${prompts.length}`);
    },
  });
  const { manager } = await fixture(model);
  try {
    await manager.agents.save("运维", { duty: "照看节点", persona: "只报结论。", tools: ["computer_exec"] });
    const result = await manager.runScheduled(due, { title: "巡检", instruction: "定时任务「巡检」\n看节点", key: "schedule:sched-9:a", agent: "运维" });
    expect(result).toMatchObject({ kind: "run", task: { kind: "schedule", agent: "运维", title: "巡检", status: "succeeded", notification: "skipped" } });
    expect(prompts[0]).toContain("你是子 bot「运维」，负责：照看节点");
    expect(await manager.memory.read("运维")).toBe("先看面板。");
    await manager.removeAgent("运维");
    const plain = await manager.runScheduled(due, { title: "巡检", instruction: "定时任务「巡检」\n看节点", key: "schedule:sched-9:b", agent: "运维" });
    expect(plain.kind === "run" && plain.task.agent).toBeUndefined();
    expect(prompts.at(-1)).not.toContain("你是子 bot");
  } finally {
    await manager.stop();
  }
});

it("tells a group the result of its schedule when there is something to tell, and the main bot once the group's bot is gone", async () => {
  const prompts: string[] = [];
  const notices = [true, false, true, true];
  let members = ["运维"];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      const notify = notices[prompts.length - 1]!;
      return toolStream("task_report", { status: "succeeded", result: `第 ${prompts.length} 次`, notify }, `r${prompts.length}`);
    },
  });
  const { manager, notify } = await fixture(model);
  try {
    await manager.agents.save("运维", { duty: "照看节点", tools: ["computer_exec"] });
    const tell = vi.fn(async () => {});
    manager.useGroups({
      get: async () => ({ title: "机房", members }),
      origin: async () => ({ channel: "group-channel", session: "g.jsonl" }),
      tell,
      leave: async () => {},
    });
    const request = (key: string) => ({ title: "巡检", instruction: "定时任务「巡检」\n看节点", key, agent: "运维", group: "g1" });
    expect(await manager.runScheduled(due, request("a"))).toMatchObject({
      // It works in the group's own conversation, whose directory the members share.
      task: { group: "g1", agent: "运维", notification: "delivered", channel: "group-channel" },
    });
    expect(prompts[0]).toContain("你在群聊「机房」里");
    expect(prompts[0]).toContain("按计划执行群里的一项定时任务");
    expect(await manager.runScheduled(due, request("b"))).toMatchObject({ task: { group: "g1", notification: "skipped" } });
    // The result alone: nobody in the group asked for it, and the main conversation hears nothing.
    const said = [{ agent: "运维", from: "agent", text: "第 1 次", status: "succeeded" }];
    await waitForTask(async () => expect(await manager.groupLog.read("g1", 10)).toMatchObject(said));
    expect(notify).not.toHaveBeenCalled();
    // One that left the group does it for the main conversation.
    members = [];
    const left = await manager.runScheduled(due, request("d"));
    expect(left.kind === "run" && left.task).toMatchObject({ agent: "运维" });
    expect(left.kind === "run" && left.task.group).toBeUndefined();
    await waitForTask(() => expect(notify).toHaveBeenCalledTimes(1));
    await manager.removeAgent("运维");
    const gone = await manager.runScheduled(due, request("c"));
    expect(gone.kind === "run" && gone.task.group).toBeUndefined();
    await waitForTask(() => expect(notify).toHaveBeenCalledTimes(2));
    expect(await manager.groupLog.read("g1", 10)).toHaveLength(1);
  } finally {
    await manager.stop();
  }
});

it("keeps a silent schedule's run from the main conversation when the worker finds nothing worth telling", async () => {
  const prompts: string[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      // A schedule task's report must say whether the main conversation hears of it.
      return toolStream(
        "task_report",
        prompts.length === 1 ? { status: "succeeded", result: "查了开票，还没开。" } : { status: "succeeded", result: "查了开票，还没开。", notify: false },
        `r${prompts.length}`,
      );
    },
  });
  const { manager, notify, scheduled } = await fixture(model);
  const onStart = vi.fn();
  try {
    const result = await manager.runScheduled(due, {
      title: "心跳",
      instruction: "心跳检查「心跳」\n检查",
      key: "schedule:sched-1:a",
      heartbeat: true,
      onStart,
    });
    expect(result).toMatchObject({ kind: "run", task: { kind: "schedule", status: "succeeded", notification: "skipped", timeLimitMinutes: 60 } });
    expect(notify).not.toHaveBeenCalled();
    expect(scheduled).toHaveBeenCalledWith(due, true);
    expect(onStart).toHaveBeenCalledWith({ taskId: result.kind === "run" ? result.task.id : "", startedAt: expect.any(Number) });
    expect(prompts[0]).toContain("委派来源信息");
    expect(prompts[0]).toContain("sched-1");
    expect(prompts[0]).toContain("对方在等演唱会开票");
    expect(prompts[0]).toContain("notify");
    // A report without `notify` is refused, naming it.
    expect(prompts[1]).toMatch(/Validation failed for tool \\"task_report\\":\\n  - notify/);

    // The main conversation's task list leaves out a run that told nobody; the next run carries on from its report.
    const status = (manager.plugin(origin).tools as AgentTool[]).find((tool) => tool.name === "task_status")!;
    expect(await status.execute({}, {} as never)).toMatchObject({ tasks: [] });
    const first = result.kind === "run" ? result.task.id : "";
    await manager.runScheduled(due, { title: "心跳", instruction: "心跳检查「心跳」\n检查", key: "schedule:sched-1:b", previous: first });
    expect(prompts.at(-1)).toContain("这个计划上一次执行");
    expect(prompts.at(-1)).toContain("查了开票，还没开。");
    expect(prompts.at(-1)).toContain("没有通知对方");
  } finally {
    await manager.stop();
  }
});

// Production, 2026-12: an admin's schedule ran with nobody behind it, so the computer refused every run (policy_denied).
it("runs a schedule for whoever set it up, so it may do what they may", async () => {
  const model = new MockLanguageModelV3({ doStream: async () => toolStream("task_report", { status: "succeeded", result: "查过了。", notify: false }, "r1") });
  const scope = { type: "guild" as const, platform: "onebot", channelId: "g1", guildId: "g1", selfId: "bot" };
  const { manager } = await fixture(model, { scheduled: async () => ({ origin: { channel: "guild-onebot-g1-bot", session: "s.jsonl", scope } }) });
  try {
    const result = await manager.runScheduled(due, {
      title: "巡检",
      instruction: "定时任务「巡检」\n看节点",
      key: "schedule:sched-7:a",
      requesters: ["admin-1"],
    });
    expect(result).toMatchObject({
      kind: "run",
      task: { source: { platform: "onebot", selfId: "bot", channelId: "g1", kind: "group", actorIds: ["admin-1"], messageIds: ["schedule:sched-7:a"] } },
    });
    // One nobody set up acts for nobody.
    const unowned = await manager.runScheduled(due, { title: "巡检", instruction: "定时任务「巡检」\n看节点", key: "schedule:sched-8:a" });
    expect(unowned.kind === "run" && unowned.task.source).toBeFalsy();
  } finally {
    await manager.stop();
  }
});

it("runs a heartbeat on the host's heartbeat model, unless its bot has a model of its own; other schedules keep the default", async () => {
  const model = new MockLanguageModelV3({ doStream: async () => toolStream("task_report", { status: "succeeded", result: "ok", notify: false }, "r") });
  let heartbeat: string | undefined = "test:cheap";
  const { manager } = await fixture(model, { modelChoices: () => ["test:first", "test:second"], heartbeatModel: () => heartbeat });
  const run = async (key: string, options: { heartbeat?: boolean; agent?: string }) => {
    const result = await manager.runScheduled(due, { title: "心跳", instruction: "心跳检查「心跳」\n检查", key, ...options });
    return result.kind === "run" ? result.task.modelRef : undefined;
  };
  try {
    expect(await run("a", { heartbeat: true })).toBe("test:cheap");
    expect(await run("b", {})).toBe("test:first");
    await manager.saveAgent("运维", { duty: "看节点", model: "test:second" });
    expect(await run("c", { heartbeat: true, agent: "运维" })).toBe("test:second");
    heartbeat = undefined;
    expect(await run("d", { heartbeat: true })).toBe("test:first");
  } finally {
    await manager.stop();
  }
});

// Memory reads in a private chat take its user from a schedule.due event that leads the turn (memorizer `participants`).
it("lets a schedule task's tools see its due event first", async () => {
  let seen: unknown;
  const probe: AgentTool = {
    name: "probe",
    inputSchema: jsonSchema({ type: "object", properties: {}, additionalProperties: false }),
    execute: async (_input, execution) => {
      seen = execution.messages[0];
      return { ok: true };
    },
  };
  let requests = 0;
  const model = new MockLanguageModelV3({
    doStream: async () =>
      ++requests === 1 ? toolStream("probe", {}, "p") : toolStream("task_report", { status: "succeeded", result: "ok", notify: false }, "r"),
  });
  const { manager } = await fixture(model, { prepare: async () => ({ config: { model, tools: [probe] } }) });
  try {
    await manager.runScheduled(due, { title: "心跳", instruction: "心跳检查「心跳」\n检查", key: "schedule:sched-1:probe", heartbeat: true });
    expect(seen).toMatchObject({
      role: "custom",
      type: "yesimbot.event",
      data: { eventType: "schedule.due", user: { id: "u" }, channel: { id: "private:u", type: 1 } },
    });
  } finally {
    await manager.stop();
  }
});

it("hands a silent schedule's finding to the main conversation and settles once it was told", async () => {
  const model = new MockLanguageModelV3({
    doStream: async () => toolStream("task_report", { status: "succeeded", result: "演唱会今天开票了。", notify: true }, "r"),
  });
  const { manager, notify } = await fixture(model);
  try {
    const result = await manager.runScheduled(due, { title: "心跳", instruction: "心跳检查「心跳」\n检查", key: "schedule:sched-1:a" });
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0]![0]).toMatchObject({ kind: "schedule", result: expect.stringContaining("演唱会今天开票了。") });
    expect(notify.mock.calls[0]![0]).not.toHaveProperty("notify");
    expect(result).toMatchObject({ kind: "run", task: { notification: "delivered" } });
  } finally {
    await manager.stop();
  }
});

it("passes what a heartbeat names through the gate, never its whole report; a settled matter comes back once to compare", async () => {
  const reports: object[] = [];
  const model = new MockLanguageModelV3({
    doStream: async () => toolStream("task_report", { status: "succeeded", result: "查了五处，都照常。", ...reports.shift() }, "r"),
  });
  const admit = vi.fn<NoticeGate["admit"]>((notice) => notice.urgent);
  const notices = vi.fn<NonNullable<TaskHost["notices"]>>((record) =>
    record.heartbeat
      ? { last: (topic) => (topic === "搜索额度" ? { topic, text: "额度用完了。", told: true, at: Date.UTC(2026, 11, 20, 1) } : undefined), admit }
      : undefined,
  );
  const { manager, notify } = await fixture(model, { notices });
  const run = (key: string, heartbeat = true) => manager.runScheduled(due, { title: "心跳", instruction: "心跳检查「心跳」\n检查", key, heartbeat });
  const tell = (topic: string, urgent = false) => ({ topic, text: `${topic}的结论。`, urgent });
  try {
    // One that names nothing to tell or not, then one settled before, come back to the worker before anything is told.
    reports.push({}, { tell: [tell("搜索额度")] }, { tell: [tell(" 扣款 失败 ", true), tell("开票了")] });
    expect(await run("a")).toMatchObject({
      task: { notification: "delivered", result: "查了五处，都照常。", notices: [{ topic: "扣款 失败", text: "扣款 失败 的结论。", urgent: true }] },
    });
    expect(JSON.stringify(model.doStreamCalls[2]!.prompt)).toContain("「搜索额度」2026-12-20 周日 09:00（UTC+8） 告诉过对方：额度用完了。");
    expect(notify).toHaveBeenCalledOnce();
    expect(admit.mock.calls.map(([notice]) => notice.topic)).toEqual(["扣款 失败", "开票了"]);
    // Compared and still worth it: the same matter under its own name goes on to the gate.
    reports.push({ tell: [tell("搜索额度", true)] }, { tell: [tell("搜索额度", true)] });
    expect(await run("b")).toMatchObject({ task: { notification: "delivered", notices: [{ topic: "搜索额度" }] } });
    reports.push({ tell: [tell("开票了")] });
    expect(await run("c")).toMatchObject({ task: { notification: "skipped" } });
    reports.push({ tell: [] });
    const quiet = await run("d");
    expect(quiet).toMatchObject({ task: { notification: "skipped" } });
    expect(quiet).not.toHaveProperty("task.notices");
    expect(notify).toHaveBeenCalledTimes(2);
    // Another schedule passes no gate and chooses with `notify`.
    reports.push({ notify: true });
    expect(await run("e", false)).toMatchObject({ task: { notification: "delivered" } });
  } finally {
    await manager.stop();
  }
});

it("stops a silent schedule's run past its time limit instead of asking the main conversation", async () => {
  const { manager, notify, overtime } = await fixture(hanging());
  try {
    const settled = manager.runScheduled(due, { title: "签到", instruction: "定时任务「签到」\n签到", key: "schedule:sched-2:a" });
    let running: Awaited<ReturnType<typeof manager.store.list>>[number] | undefined;
    await waitForTask(async () => {
      running = (await manager.store.list()).find((task) => task.status === "running");
      expect(running).toBeDefined();
    });
    expect(await manager.checkOvertime(running!.deadlineAt!)).toBe(1);
    const result = await settled;
    expect(result).toMatchObject({ kind: "run", task: { status: "cancelled", result: expect.stringContaining("超过 60 分钟仍未完成，已停止") } });
    expect(overtime).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  } finally {
    await manager.stop();
  }
});

it("resolves a scheduled run still going when Core stops", async () => {
  const { manager } = await fixture(hanging());
  const settled = manager.runScheduled(due, { title: "签到", instruction: "定时任务「签到」\n签到", key: "schedule:sched-3:a" });
  await waitForTask(async () => expect((await manager.store.list())[0]?.status).toBe("running"));
  await manager.stop();
  await expect(settled).resolves.toEqual({ kind: "closed" });
});

it("gives a schedule task what the main conversation could do for it, except speaking and writing memory", () => {
  const allowed = (plugin: string, name: string) =>
    executionAllowed({ name, capability: builtinToolCapability(plugin, name), executionKind: undefined }, "schedule");
  for (const [plugin, name] of [
    ["core", "computer_browser"],
    ["core", "bash"],
    ["core", "render"],
    ["yesimbot-google", "gmail"],
    ["yesimbot-google", "gmail_send"],
    ["core", "schedule_update"],
    ["core", "recall"],
    ["core", "read_conversation"],
  ])
    expect([name, allowed(plugin!, name!)]).toEqual([name, true]);
  for (const [plugin, name] of [
    ["core", "send_message"],
    ["core", "task_create"],
    ["core", "remember"],
    ["core", "schedule_delete"],
    ["yesimbot-sticker-manager", "sticker_send"],
    ["yesimbot-console", "relay_to_conversation"],
  ])
    expect([name, allowed(plugin!, name!)]).toEqual([name, false]);
  // Other workers keep their own kind of work: no memory for a service task.
  expect(executionAllowed({ name: "recall", capability: builtinToolCapability("core", "recall") }, "service")).toBe(false);
});
