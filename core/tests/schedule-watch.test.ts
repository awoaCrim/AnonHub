import { configureLogging, systemClock } from "@yesimbot/foundation";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { Heartbeats } from "../src/heartbeat/index.js";
import type { EventRecord } from "../src/kernel.js";
import { ScheduleScheduler, type BackgroundRunner } from "../src/schedule/scheduler.js";
import { ScheduleStore, type ScheduleScope } from "../src/schedule/store.js";
import { createScheduleTools } from "../src/schedule/tools.js";
import { MAX_WATCH_OUTPUT, type WatchShellResult } from "../src/schedule/watch.js";
import { createSecretsPlugin } from "../src/secrets/index.js";
import { disposeScheduleModels, scheduleModel, tableOf } from "./helpers/schedule-support.js";

const scope = { type: "direct", platform: "web", channelId: "room-1", selfId: "bot-1", userId: "owner" } satisfies ScheduleScope;
const T0 = Date.parse("2026-08-01T00:00:00.000Z");
const FIVE = 5 * 60_000;

const printed = (stdout: string): WatchShellResult => ({ output: { exitCode: 0, stdout, stderr: "" } });

let store: ScheduleStore;
let scheduler: ScheduleScheduler;
let answer: WatchShellResult;
const shell = vi.fn(async () => answer);
const ran = vi.fn<BackgroundRunner["runScheduled"]>();
/** How the next background runs end. */
let ending: { status: string; notification?: string };

beforeEach(async () => {
  configureLogging({ sink: () => {} });
  vi.clearAllMocks();
  ending = { status: "succeeded", notification: "delivered" };
  ran.mockImplementation(async () => ({ kind: "run", task: { id: "task-1", ...ending } as never }));
  store = new ScheduleStore(tableOf(await scheduleModel()), systemClock(), { minCronIntervalMinutes: 15, maxEnabledSchedules: 20 });
  scheduler = new ScheduleScheduler(store, {
    messenger: { post: vi.fn(async () => {}) },
    tasks: { runScheduled: ran },
    shell,
    isOwner: () => false,
    clock: systemClock(),
    heartbeats: new Heartbeats({ quietStart: "23:00", quietEnd: "08:00", dailyNotices: 6, cooldownMinutes: 60 }, systemClock()),
    timer: (callback, milliseconds) => {
      const handle = setTimeout(callback, milliseconds);
      return () => clearTimeout(handle);
    },
  });
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(async () => {
  scheduler.stop();
  vi.useRealTimers();
  await disposeScheduleModels();
});

const watching = (output?: string) =>
  store.create(scope, {
    title: "价格",
    prompt: "价格变了告诉我。",
    delivery: "silent",
    kind: "cron",
    cron: "*/5 * * * *",
    watch: { command: "price", ...(output === undefined ? {} : { output }) },
  });
const only = async () => (await store.list(scope))[0]!;
const told = (call = 0) => (ran.mock.calls[call]![0] as EventRecord).text;

it("runs no model and leaves no run while the command prints the same", async () => {
  answer = printed("100\r\n");
  await watching("100");
  await scheduler.start();
  await vi.advanceTimersByTimeAsync(3 * FIVE);
  expect(shell).toHaveBeenCalledTimes(3);
  expect(shell).toHaveBeenCalledWith(expect.objectContaining({ platform: "web", channelId: "room-1" }), "price");
  expect(ran).not.toHaveBeenCalled();
  expect((await store.listRunsManaged((await only()).id)).runs).toEqual([]);
  expect((await only()).watch).toMatchObject({ output: "100", checkedAt: new Date(T0 + 3 * FIVE).toISOString() });
});

it("does the task once with both outputs when the command prints something else", async () => {
  answer = printed("100");
  await watching("100");
  await scheduler.start();
  await vi.advanceTimersByTimeAsync(FIVE);
  answer = printed("80");
  await vi.advanceTimersByTimeAsync(3 * FIVE);
  expect(ran).toHaveBeenCalledTimes(1);
  expect(told()).toContain("价格变了告诉我。");
  expect(told()).toMatch(/上次的输出：\n100\n这次的输出：\n80$/);
  expect((await store.listRunsManaged((await only()).id)).runs).toMatchObject([{ status: "completed", notified: true }]);
});

it("only records where things stand on a first check", async () => {
  answer = printed("100");
  await watching();
  await scheduler.start();
  await vi.advanceTimersByTimeAsync(FIVE);
  expect(ran).not.toHaveBeenCalled();
  expect((await only()).watch?.output).toBe("100");
});

it("tells of a failing command once, and of nothing when it prints the same again afterwards", async () => {
  await watching("100");
  answer = { output: { exitCode: 7, stdout: "", stderr: "no route" } };
  await scheduler.start();
  await vi.advanceTimersByTimeAsync(2 * FIVE);
  expect(ran).toHaveBeenCalledTimes(1);
  expect(told()).toContain("退出码 7：no route");
  expect((await only()).watch).toMatchObject({ output: "100", failing: true, problem: "退出码 7：no route" });
  answer = printed("100");
  await vi.advanceTimersByTimeAsync(FIVE);
  expect(ran).toHaveBeenCalledTimes(1);
  expect((await only()).watch).not.toHaveProperty("failing");
});

it("does nothing while the computer cannot be reached, and says so in the plan", async () => {
  await watching("100");
  answer = { unavailable: "电脑没有连上" };
  await scheduler.start();
  await vi.advanceTimersByTimeAsync(2 * FIVE);
  expect(ran).not.toHaveBeenCalled();
  expect((await only()).watch).toMatchObject({ output: "100", problem: "电脑没有连上" });
});

it("finds a change again when its task never got to run", async () => {
  await watching("100");
  answer = printed("80");
  ran.mockRejectedValueOnce(new Error("no model"));
  await scheduler.start();
  await vi.advanceTimersByTimeAsync(FIVE);
  expect((await only()).watch?.output).toBe("100");
  await vi.advanceTimersByTimeAsync(2 * FIVE);
  expect(ran).toHaveBeenCalledTimes(2);
  expect((await only()).watch?.output).toBe("80");
});

it("does not check again while the task it started is still going", async () => {
  await watching("100");
  answer = printed("80");
  let end = () => {};
  ran.mockImplementationOnce(() => new Promise((resolve) => (end = () => resolve({ kind: "run", task: { id: "t", ...ending } as never }))));
  await scheduler.start();
  await vi.advanceTimersByTimeAsync(3 * FIVE);
  expect(shell).toHaveBeenCalledTimes(1);
  end();
  await vi.advanceTimersByTimeAsync(FIVE);
  expect(shell).toHaveBeenCalledTimes(2);
  expect(ran).toHaveBeenCalledTimes(1);
});

it("keeps an open edit valid across checks and drops what a changed command printed", async () => {
  answer = printed("100");
  await watching("100");
  const [before] = await store.listAll();
  await scheduler.start();
  await vi.advanceTimersByTimeAsync(FIVE);
  await store.updateManaged(before!.id, before!.revision, { watch: { command: "price --eur" } });
  expect((await only()).watch).toEqual({ command: "price --eur" });
});

it("checks first when it is run by hand, and does the task only on a change", async () => {
  answer = printed("100");
  const { id } = await watching("100");
  await store.pause(scope, id);
  await scheduler.start();
  expect(await scheduler.runNow(id)).toBe(false);
  expect(ran).not.toHaveBeenCalled();
  expect((await only()).watch).toMatchObject({ output: "100", checkedAt: new Date(T0).toISOString() });
  answer = printed("80");
  expect(await scheduler.runNow(id)).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(told()).toMatch(/上次的输出：\n100\n这次的输出：\n80$/);
  expect(await only()).toMatchObject({ state: "paused", watch: { output: "80" } });
});

it("checks nothing that comes due while a change found by hand is being taken up", async () => {
  answer = printed("80");
  const { id } = await watching("100");
  await scheduler.start();
  const start = store.startNow.bind(store);
  let begin!: () => void;
  vi.spyOn(store, "startNow").mockImplementationOnce(async (...args) => {
    await new Promise<void>((resolve) => (begin = resolve));
    return start(...args);
  });
  const byHand = scheduler.runNow(id);
  await vi.advanceTimersByTimeAsync(FIVE);
  expect(shell).toHaveBeenCalledTimes(1);
  begin();
  expect(await byHand).toBe(true);
  await vi.advanceTimersByTimeAsync(FIVE);
  expect(ran).toHaveBeenCalledTimes(1);
  expect((await only()).watch).toMatchObject({ output: "80" });
});

it("does the task without a check when told to, and leaves what the watch saw as it was", async () => {
  answer = printed("80");
  const { id } = await watching("100");
  await scheduler.start();
  expect(await scheduler.runNow(id, { skipCheck: true })).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(shell).not.toHaveBeenCalled();
  expect(told()).toMatch(/没有先运行盯着的命令[^]*上次的输出：\n100$/);
  expect((await only()).watch).toMatchObject({ output: "100" });
});

it("holds a plan without its watch to the usual interval again", async () => {
  const { id } = await watching("100");
  await expect(store.update(scope, id, { watch: null })).rejects.toMatchObject({ code: "invalid_schedule" });
  await store.update(scope, id, { watch: null, kind: "cron", cron: "0 * * * *" });
  expect(await only()).not.toHaveProperty("watch");
});

it("takes a watch only on a recurring task", async () => {
  const watch = { command: "price" };
  await expect(store.create(scope, { title: "t", prompt: "p", kind: "once", at: new Date(T0 + FIVE).toISOString(), watch })).rejects.toMatchObject({
    code: "schedule_watch_invalid",
  });
  await expect(store.create(scope, { title: "t", prompt: "p", kind: "cron", cron: "0 * * * *", purpose: "heartbeat", watch })).rejects.toMatchObject({
    code: "schedule_watch_invalid",
  });
});

it("tries the command when a plan is made, and saves nothing when it does not work", async () => {
  const [create] = createScheduleTools(scope, store, { shell });
  const input = { title: "价格", prompt: "p", delivery: "silent", cron: "*/5 * * * *", watch: "price" };
  for (const failed of [{ output: { exitCode: 1, stderr: "bad flag" } }, printed("x".repeat(MAX_WATCH_OUTPUT + 1)), { unavailable: "电脑没有连上" }]) {
    answer = failed;
    expect(await create!.execute(input, {} as never)).toMatchObject({ error: { code: "schedule_watch_failed" }, changed: false, watch: expect.any(String) });
  }
  expect(await store.list(scope)).toEqual([]);
  answer = printed("100");
  expect(await create!.execute(input, {} as never)).toMatchObject({ watchOutput: "100", watch: { command: "price" } });
  expect((await only()).watch).toMatchObject({ command: "price", output: "100" });
});

it("offers no watch where commands may not be run", () => {
  const offered = (tools: ReturnType<typeof createScheduleTools>) => tools.map((tool) => "watch" in ((tool.inputSchema as { shape?: object }).shape ?? {}));
  expect(offered(createScheduleTools(scope, store))).toEqual([false, false, false, false]);
  expect(offered(createScheduleTools(scope, store, { shell }))).toEqual([true, false, true, false]);
});

it("stores the reference to a secret, never its value", async () => {
  answer = printed("100");
  const secrets = [{ name: "shop", note: "", value: "pa55-word" }];
  const tools = createScheduleTools(scope, store, { shell }).map((tool) => ({ ...tool, capability: { platforms: [], executionKind: "service" as const } }));
  const [create] = (await createSecretsPlugin(secrets).extendTools!(tools, {} as never)) as typeof tools;
  await create!.execute({ title: "t", prompt: "用 {{secret:shop}} 登录", cron: "*/5 * * * *", watch: "price -u {{secret:shop}}" }, {} as never);
  expect(await only()).toMatchObject({ prompt: "用 {{secret:shop}} 登录", watch: { command: "price -u {{secret:shop}}" } });
});
