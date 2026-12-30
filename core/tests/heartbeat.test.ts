import type { AgentTool } from "@yesimbot/agent-runtime";
import { channelStorageDirectory } from "@yesimbot/contracts";
import { configureLogging, manualClock, systemClock, type ManualClock } from "@yesimbot/foundation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { quietUntil } from "../src/heartbeat/gate.js";
import { Heartbeats } from "../src/heartbeat/index.js";
import { createPreferenceTool } from "../src/heartbeat/tools.js";
import { PinStore } from "../src/pins/store.js";
import { ScheduleScheduler, type BackgroundRunner } from "../src/schedule/scheduler.js";
import { ScheduleStore, type ScheduleScope } from "../src/schedule/store.js";
import { disposeScheduleModels, scheduleModel, tableOf } from "./helpers/schedule-support.js";

const LIMITS = { quietStart: "23:00", quietEnd: "08:00", dailyNotices: 2, cooldownMinutes: 60 };
const MINUTE = 60_000;
/** 12:00 in Asia/Shanghai. */
const NOON = Date.UTC(2026, 11, 22, 4);
const web = { type: "direct", platform: "web", selfId: "bot", channelId: "owner.1", userId: "owner.1" } as const satisfies ScheduleScope;
const channel = channelStorageDirectory(web);

let clock: ManualClock;
let heartbeats: Heartbeats;

beforeEach(async () => {
  configureLogging({ sink: () => {} });
  await scheduleModel();
  clock = manualClock(NOON);
  heartbeats = new Heartbeats(LIMITS, clock);
});

afterEach(async () => {
  vi.useRealTimers();
  await disposeScheduleModels();
});

const matter = (topic: string, urgent = false) => ({ topic, text: `${topic}的经过`, urgent });
const routine = (topic: string) => heartbeats.notices(channel).admit(matter(topic));
const call = (tool: AgentTool<never>, input: object) => tool.execute(input as never, {} as never);

describe("quiet hours", () => {
  const at = (time: string, timeZone = "Asia/Shanghai") => manualClock(Date.parse(`2026-12-22T${time}:30Z`), timeZone);
  it("end at the next end time in the configured zone, across midnight or within a day", () => {
    expect(quietUntil(LIMITS, at("15:10"))).toBe(Date.parse("2026-12-23T00:00:00Z"));
    expect(quietUntil(LIMITS, at("23:59"))).toBe(Date.parse("2026-12-23T00:00:00Z"));
    expect(quietUntil(LIMITS, at("14:59"))).toBeUndefined();
    expect(quietUntil(LIMITS, at("08:00", "America/Los_Angeles"))).toBe(Date.parse("2026-12-22T16:00:00Z"));
    expect(quietUntil({ ...LIMITS, quietStart: "12:00", quietEnd: "13:30" }, at("04:15"))).toBe(Date.parse("2026-12-22T05:30:00Z"));
    expect(quietUntil({ ...LIMITS, quietStart: "08:00" }, at("20:00"))).toBeUndefined();
  });

  it("end when the clock on the wall says so on the days it changes", () => {
    const until = (instant: string, limits = LIMITS) => new Date(quietUntil(limits, manualClock(Date.parse(instant), "America/Los_Angeles"))!).toISOString();
    // 23:30 before a day of 23 hours, and before one of 25.
    expect(until("2026-03-08T07:30:00Z")).toBe("2026-03-08T15:00:00.000Z");
    expect(until("2026-11-01T06:30:00Z")).toBe("2026-11-01T16:00:00.000Z");
    // 01:10 comes twice that night; this is the second.
    expect(until("2026-11-01T09:10:00Z", { ...LIMITS, quietEnd: "01:30" })).toBe("2026-11-01T09:30:00.000Z");
  });
});

describe("what a heartbeat may tell", () => {
  it("waits out the cooldown, then the day; an urgent finding never waits", () => {
    expect(routine("一")).toBe(true);
    heartbeats.settled(channel, [matter("一")], true);
    expect(heartbeats.gate(channel)).toEqual({ open: false, closed: expect.stringContaining("13:00") });
    expect(routine("二")).toBe(false);
    expect(heartbeats.notices(channel).admit(matter("扣款失败", true))).toBe(true);
    clock.advance(60 * MINUTE);
    expect(routine("二")).toBe(true);
    heartbeats.settled(channel, [matter("二")], true);
    clock.advance(3 * 60 * MINUTE);
    expect(heartbeats.gate(channel)).toEqual({ open: false, closed: "今天的 2 次已经说完" });
    // The next day, once the quiet hours are over.
    clock.set(Date.UTC(2026, 11, 23, 0));
    expect(heartbeats.gate(channel)).toEqual({ open: true });
  });

  it("keeps a finding that has to wait on the pinned list until it is told or judged, and remembers what was told", () => {
    heartbeats.settled(channel, [matter("一")], true);
    routine("开票了");
    routine("开票了");
    expect(heartbeats.watched(channel)).toEqual([expect.objectContaining({ what: "开票了", state: "开票了的经过", kind: "untold" })]);
    expect(heartbeats.summary(channel)).toContain("还没告诉对方的");
    expect(heartbeats.notices(channel).last("开票了")).toBeUndefined();
    heartbeats.settled(channel, [matter("开票了")], true);
    expect(heartbeats.watched(channel)).toEqual([]);
    expect(heartbeats.notices(channel).last("开票了")).toEqual({ topic: "开票了", text: "开票了的经过", told: true, at: NOON });
    expect(heartbeats.summary(channel)).toContain("2026-12-22 周二 12:00（UTC+8） 「开票了」已告诉对方：开票了的经过");
    clock.advance(60 * MINUTE);
    routine("没说成");
    heartbeats.settled(channel, [matter("没说成")], false);
    expect(heartbeats.watched(channel)).toEqual([]);
    // Judged not worth telling: remembered, so no later round raises it again, and it uses up none of the day's times.
    expect(heartbeats.notices(channel).last("没说成")).toMatchObject({ told: false });
    expect(heartbeats.summary(channel)).toContain("「没说成」主对话看过，决定不说：没说成的经过");
    expect(heartbeats.gate(channel)).toEqual({ open: true });
  });

  it("counts what is told together as one time, and keeps what never reached the bot", () => {
    heartbeats.settled(channel, [matter("一"), matter("二")], true);
    clock.advance(60 * MINUTE);
    expect(heartbeats.gate(channel)).toEqual({ open: true });
    heartbeats.keep(channel, [matter("三")]);
    expect(heartbeats.watched(channel)).toEqual([expect.objectContaining({ what: "三", kind: "untold" })]);
    heartbeats.spoke(channel);
    expect(heartbeats.gate(channel)).toEqual({ open: false, closed: "今天的 2 次已经说完" });
  });

  it("keeps every conversation to itself", () => {
    heartbeats.settled(channel, [matter("一")], true);
    new PinStore(clock).add(channel, { kind: "todo", what: "续费", state: "" });
    expect(heartbeats.gate("other")).toEqual({ open: true });
    expect(heartbeats.watched("other")).toEqual([]);
  });
});

describe("what a heartbeat reads first", () => {
  it("is the pinned list, but only what is still to be told where the list is in sight anyway", () => {
    expect(heartbeats.summary(channel)).toContain("清单里还没有要照看的事。");
    const pins = new PinStore(clock);
    pins.add(channel, { kind: "todo", what: "域名续费", state: "等账单" });
    pins.add(channel, { kind: "rule", what: "金额都写含税价", state: "" });
    heartbeats.settled(channel, [matter("一")], true);
    routine("开票了");
    const all = heartbeats.summary(channel);
    for (const text of ["还没完的事：\n- [", "域名续费：等账单（", "要照办的口径：", "金额都写含税价", "还没告诉对方的", "开票了：开票了的经过"])
      expect(all).toContain(text);
    const inSight = heartbeats.summary(channel, true);
    expect(inSight).toContain("开票了：开票了的经过");
    for (const text of ["域名续费", "含税价", "还没有要照看的事"]) expect(inSight).not.toContain(text);
    expect(heartbeats.watched(channel).map((item) => item.what)).toEqual(["域名续费", "开票了"]);
  });
});

describe("the preference tool", () => {
  it("changes only the preferences named, and null goes back to the setting", async () => {
    const changed = vi.fn(async () => {});
    const tool = createPreferenceTool(heartbeats, channel, changed) as AgentTool<never>;
    const own = { quietHours: { start: "23:00", end: "08:00" }, dailyNotices: 2, cooldownMinutes: 60 };
    expect(await call(tool, {})).toEqual(own);
    expect(changed).not.toHaveBeenCalled();
    expect(await call(tool, { quietHours: "none", dailyNotices: 10 })).toEqual({ ...own, quietHours: "none", dailyNotices: 10 });
    expect(await call(tool, { cooldownMinutes: 0 })).toEqual({ quietHours: "none", dailyNotices: 10, cooldownMinutes: 0 });
    expect(await call(tool, { quietHours: null, dailyNotices: null })).toEqual({ ...own, cooldownMinutes: 0 });
    expect(changed).toHaveBeenCalledTimes(3);
  });
});

describe("the scheduler", () => {
  const start = async (instant: string) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(instant));
    const store = new ScheduleStore(tableOf(await scheduleModel()), systemClock(), { minCronIntervalMinutes: 15, maxEnabledSchedules: 20 });
    const own = new Heartbeats(LIMITS, systemClock());
    const runScheduled = vi.fn<BackgroundRunner["runScheduled"]>(async (_event, request) => ({
      kind: "run",
      task: {
        id: "t",
        key: request.key,
        channel: "c",
        session: "s",
        kind: "schedule",
        instruction: "",
        status: "succeeded",
        createdAt: 0,
        updatedAt: 0,
        notification: "skipped",
      },
    }));
    const postAndReport = vi.fn(async () => ({ kind: "run", outcome: { status: "done" as const, delivered: true } }));
    const scheduler = new ScheduleScheduler(store, {
      messenger: { post: async () => {}, postAndReport },
      tasks: { runScheduled },
      clock: systemClock(),
      heartbeats: own,
      isOwner: (context) => context.platform === "web",
      timer: (callback, milliseconds) => {
        const handle = setTimeout(callback, milliseconds);
        return () => clearTimeout(handle);
      },
    });
    const heartbeat = (delivery: "silent" | "channel") =>
      store.create(web, { title: "心跳", prompt: "照看", purpose: "heartbeat", delivery, kind: "cron", cron: "*/30 * * * *", timeZone: "Asia/Shanghai" });
    return { store, own, runScheduled, postAndReport, scheduler, heartbeat };
  };

  it("does not wake a heartbeat in quiet hours, leaves no runs of them, and carries on when they end", async () => {
    // 22:45 in Asia/Shanghai.
    const f = await start("2026-12-22T14:45:00Z");
    const row = await f.heartbeat("silent");
    const task = await f.store.create(web, { title: "夜里的事", prompt: "做", delivery: "silent", kind: "cron", cron: "0 3 * * *", timeZone: "Asia/Shanghai" });
    await f.scheduler.start();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect((await f.store.list(web)).find((item) => item.id === row.id)!.nextRunAt).toBe("2026-12-23T00:00:00.000Z");
    expect(f.runScheduled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9 * 60 * MINUTE);
    // The quiet hours are the heartbeat's alone.
    expect((await f.store.listRunsManaged(task.id)).runs).toHaveLength(1);
    expect((await f.store.listRunsManaged(row.id)).runs.map((run) => run.occurrenceAt)).toEqual(["2026-12-23T00:00:00.000Z"]);
    f.scheduler.stop();
  });

  it("comes due by its own rule again once the quiet hours are lifted", async () => {
    const f = await start("2026-12-22T14:45:00Z");
    const row = await f.heartbeat("silent");
    await f.scheduler.start();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    f.own.prefer(channel, { quietStart: "00:00", quietEnd: "00:00" });
    await f.store.reviseHeartbeats();
    expect((await f.store.list(web)).find((item) => item.id === row.id)!.nextRunAt).toBe("2026-12-22T15:30:00.000Z");
    f.scheduler.stop();
  });

  it("speaks in the conversation when it may, and works in the background until it may again", async () => {
    const f = await start("2026-12-22T04:15:00Z");
    await f.heartbeat("channel");
    await f.scheduler.start();
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(f.postAndReport).toHaveBeenCalledOnce();
    expect(f.runScheduled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(f.postAndReport).toHaveBeenCalledOnce();
    expect(f.runScheduled).toHaveBeenCalledOnce();
    expect(f.runScheduled.mock.calls[0]![1]).toMatchObject({
      heartbeat: true,
      instruction: expect.stringContaining("现在先不说：刚说过一次，2026-12-22 周二 13:30（UTC+8） 以后再说"),
    });
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(f.postAndReport).toHaveBeenCalledTimes(2);
    f.scheduler.stop();
  });
});
