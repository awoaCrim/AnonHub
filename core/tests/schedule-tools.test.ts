import type { AgentTool } from "@yesimbot/agent-runtime";
import { asSchema } from "ai";
import { describe, expect, it, vi, type Mock } from "vitest";
import type { z } from "zod/v4";

import { reject } from "../src/schedule/errors.js";
import type { ScheduleStore, ScheduleScope } from "../src/schedule/store.js";
import { createScheduleTools } from "../src/schedule/tools.js";
import type { Schedule, ScheduleProjection } from "../src/schedule/types.js";

const TOOL_NAMES = ["schedule_create", "schedule_list", "schedule_update", "schedule_delete"] as const;

const scope = { type: "guild", platform: "test", channelId: "room-1", guildId: "room-1", selfId: "bot-1" } satisfies ScheduleScope;

type StoreDouble = { create: Mock; list: Mock; update: Mock; pause: Mock; resume: Mock; cancel: Mock; find: Mock; listAll: Mock; listRunsManaged: Mock };

function createStoreDouble() {
  return {
    create: vi.fn(),
    // A schedule of the current conversation unless a test says otherwise.
    find: vi.fn(async (id: string) => ({ schedule: makeSchedule({ id }), scope })),
    listAll: vi.fn(),
    listRunsManaged: vi.fn(),
    list: vi.fn(),
    update: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    cancel: vi.fn(),
    limits: { minCronIntervalMinutes: 15, maxEnabledSchedules: 20 },
  };
}

/** As in the owner's own conversations, whose tools reach every conversation's plans. */
function createTools(store: StoreDouble): AgentTool[] {
  return createScheduleTools(scope, store as unknown as ScheduleStore, { everywhere: true });
}

function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: "s-1",
    type: "shared",
    platform: "test",
    selfId: "bot-1",
    channelId: "room-1",
    title: "Standup",
    prompt: "Run the daily standup.",
    delivery: "channel",
    kind: "once",
    at: "2030-01-01T00:00:00.000Z",
    state: "enabled",
    nextRunAt: "2030-01-01T00:00:00.000Z",
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  } as Schedule;
}

function validator(tool: AgentTool): (input: unknown) => boolean {
  return (input) => (tool.inputSchema as z.ZodType).safeParse(input).success;
}

async function execute(tool: AgentTool, input: unknown): Promise<unknown> {
  return tool.execute!(input, {} as never);
}

describe("schedule agent tools", () => {
  it("gives a schedule only to a 子 bot that exists", async () => {
    const store = createStoreDouble();
    store.create.mockResolvedValue(makeSchedule({ agent: "运维", delivery: "silent" }));
    store.update.mockResolvedValue(makeSchedule({ agent: "运维", delivery: "silent" }));
    const agents = vi.fn(async (name: string) => (name === "运维" ? {} : undefined));
    const [create, , update] = createScheduleTools(scope, store as unknown as ScheduleStore, { agents });
    const input = { title: "巡检", prompt: "看节点", cron: "0 9 * * *" };
    expect(await execute(create!, { ...input, agent: "没有的" })).toMatchObject({ ok: false, error: { code: "schedule_agent_invalid" }, changed: false });
    expect(await execute(update!, { id: "s-1", agent: "没有的" })).toMatchObject({ ok: false, error: { code: "schedule_agent_invalid" } });
    expect(store.create).not.toHaveBeenCalled();
    expect(store.update).not.toHaveBeenCalled();
    expect(await execute(create!, { ...input, agent: "运维" })).toMatchObject({ agent: "运维", delivery: "silent" });
    expect(store.create).toHaveBeenCalledWith(scope, expect.objectContaining({ agent: "运维" }), []);
    // An empty name gives it back; nothing is looked up for it.
    await execute(update!, { id: "s-1", agent: "" });
    expect(store.update).toHaveBeenCalledWith(scope, "s-1", { agent: "" });
  });

  it("makes a group's schedule the work of the member that creates it", async () => {
    const store = createStoreDouble();
    store.create.mockResolvedValue(makeSchedule({ agent: "运维", delivery: "silent", groupId: "g1" }));
    const inside = { ...scope, groupId: "g1" };
    const [create, , update] = createScheduleTools(inside, store as unknown as ScheduleStore, { agents: async () => ({}), member: "运维" });
    const input = { title: "巡检", prompt: "看节点", cron: "0 9 * * *" };
    expect(validator(create!)(input)).toBe(true);
    for (const own of [{ agent: "巡检" }, { delivery: "channel" }, { purpose: "heartbeat" }]) {
      expect(validator(create!)({ ...input, ...own })).toBe(false);
      expect(validator(update!)({ id: "s-1", ...own })).toBe(false);
    }
    await execute(create!, input);
    expect(store.create).toHaveBeenCalledWith(inside, expect.objectContaining({ agent: "运维" }), []);
  });

  it("exposes exactly the three schedule management tools in order", () => {
    expect(createTools(createStoreDouble()).map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
  });

  it("create schema accepts exactly one canonical rule and rejects channel targets", () => {
    const [createTool] = createTools(createStoreDouble());
    const validate = validator(createTool);
    expect(validate({ title: "Standup", prompt: "Run it.", at: "2030-01-01T00:00:00Z" })).toBe(true);
    expect(validate({ title: "Standup", prompt: "Run it.", cron: "0 9 * * 1" })).toBe(true);
    expect(validate({ title: "Standup", prompt: "Run it.", delivery: "silent", cron: "0 9 * * 1" })).toBe(true);
    expect(validate({ title: "Standup", prompt: "Run it.", delivery: "unknown", cron: "0 9 * * 1" })).toBe(false);
    expect(validate({ title: "Standup", prompt: "Run it." })).toBe(false);
    expect(validate({ title: "Standup", prompt: "Run it.", at: "2030-01-01T00:00:00Z", cron: "0 9 * * 1" })).toBe(false);
    expect(validate({ title: "Standup", prompt: "Run it.", at: "2030-01-01T00:00:00Z", channelId: "room-1" })).toBe(false);
    expect(validate({ title: "Standup", prompt: "Run it.", at: "2030-01-01T00:00:00Z", platform: "onebot" })).toBe(false);
    expect(validate({ title: "Standup", prompt: "Run it.", at: "2030-01-01T00:00:00Z", selfId: "bot-1" })).toBe(false);
  });

  it("offers heartbeats only in QQ and web direct conversations without adding target parameters", () => {
    const webScope = { type: "direct", platform: "web", selfId: "web", channelId: "web-user", userId: "web-user" } satisfies ScheduleScope;
    const qqScope = { type: "direct", platform: "onebot", selfId: "qq-bot", channelId: "private:user", userId: "user" } satisfies ScheduleScope;
    const webGroup = { type: "guild", platform: "web", selfId: "web", channelId: "room", guildId: "room" } satisfies ScheduleScope;
    const otherScope = { type: "direct", platform: "xiaoheihe", selfId: "x", channelId: "u", userId: "u" } satisfies ScheduleScope;
    for (const current of [webScope, qqScope, webGroup, otherScope]) {
      const allowed = current === webScope || current === qqScope;
      const [createTool, , updateTool] = createScheduleTools(current, createStoreDouble() as unknown as ScheduleStore);
      const create = validator(createTool);
      const update = validator(updateTool);
      expect(create({ title: "检查", prompt: "检查进展", purpose: "task", cron: "*/30 * * * *" })).toBe(true);
      expect(create({ title: "检查", prompt: "检查进展", purpose: "heartbeat", cron: "*/30 * * * *" })).toBe(allowed);
      expect(update({ id: "s-1", purpose: "heartbeat" })).toBe(allowed);
      expect(create({ title: "检查", prompt: "检查进展", cron: "*/30 * * * *", platform: "onebot", channelId: "other" })).toBe(false);
      expect(update({ id: "s-1", channelId: "other" })).toBe(false);
      if (current === webScope) expect(createTool.description).toContain("网页私聊");
      if (!allowed) {
        expect(createTool.description).toContain("当前会话不支持心跳");
        expect(createTool.description).toContain("该 QQ 会话或网页私聊");
        expect(createTool.description).not.toContain("cron=*/30");
      }
    }
  });

  it("update schema permits a rule replacement or none and rejects channel targets", () => {
    const [, , updateTool] = createTools(createStoreDouble());
    const validate = validator(updateTool);
    expect(validate({ id: "s-1" })).toBe(true);
    expect(validate({ id: "s-1", title: "New" })).toBe(true);
    expect(validate({ id: "s-1", at: "2030-01-01T00:00:00Z" })).toBe(true);
    expect(validate({ id: "s-1", cron: "0 9 * * 1" })).toBe(true);
    expect(validate({ id: "s-1", title: "New", cron: "0 9 * * 1" })).toBe(true);
    expect(validate({ id: "s-1", delivery: "silent" })).toBe(true);
    expect(validate({ id: "s-1", delivery: "unknown" })).toBe(false);
    expect(validate({ id: "s-1", at: "2030-01-01T00:00:00Z", cron: "0 9 * * 1" })).toBe(false);
    expect(validate({ id: "s-1", channelId: "room-1" })).toBe(false);
    expect(validate({ id: "s-1", at: "2030-01-01T00:00:00Z", platform: "onebot" })).toBe(false);
  });

  it("update schema takes an optional state of enabled, paused or cancelled", () => {
    const validate = validator(createTools(createStoreDouble())[2]!);
    for (const state of ["enabled", "paused", "cancelled"]) expect(validate({ id: "s-1", state })).toBe(true);
    expect(validate({ id: "s-1", title: "新标题", state: "paused" })).toBe(true);
    expect(validate({ id: "s-1", state: "completed" })).toBe(false);
  });

  it("list schema takes all, id and before, and no channel target", () => {
    const [, listTool] = createTools(createStoreDouble());
    const validate = validator(listTool);
    expect(validate({})).toBe(true);
    expect(validate({ all: true })).toBe(true);
    expect(validate({ id: "s-1", before: "c1" })).toBe(true);
    expect(validate({ channelId: "room-2" })).toBe(false);
  });

  it("offers only this conversation's plans outside the owner's", async () => {
    const store = createStoreDouble();
    const [, listTool] = createScheduleTools(scope, store as unknown as ScheduleStore);
    expect(validator(listTool)({ all: true })).toBe(false);
    expect(listTool.description).not.toContain("all=true");
    store.listRunsManaged.mockResolvedValue({ runs: [], nextCursor: null });
    await execute(listTool, { id: "s-1" });
    expect(store.find).toHaveBeenCalledWith("s-1", scope);
  });

  it("lists every conversation's schedules with where each runs, and one schedule in full with its runs", async () => {
    const store = createStoreDouble();
    const other = makeSchedule({ id: "s-9", channelId: "room-2", nextRunAt: "2030-01-01T00:00:00.000Z", prompt: "签到" });
    store.listAll.mockResolvedValue([
      { ...makeSchedule({ nextRunAt: null }), revision: "r" },
      { ...other, revision: "r" },
    ]);
    const [, listTool] = createTools(store);
    expect(await execute(listTool, { all: true })).toEqual([
      expect.objectContaining({ id: "s-9", platform: "test", type: "shared", channelId: "room-2" }),
      expect.objectContaining({ id: "s-1", channelId: "room-1" }),
    ]);
    expect(JSON.stringify(await execute(listTool, { all: true }))).not.toMatch(/revision|prompt|requesters/);

    store.find.mockResolvedValue({ schedule: other, scope: { ...scope, channelId: "room-2" } });
    store.listRunsManaged.mockResolvedValue({
      runs: [
        {
          id: "r1",
          scheduleId: "s-9",
          occurrenceAt: "o",
          recordedAt: "x",
          status: "failed",
          purpose: "task",
          delivery: "channel",
          error: { code: "turn_failed", message: "执行轮次失败" },
        },
      ],
      nextCursor: null,
      retainedLimit: 50,
    });
    expect(await execute(listTool, { id: "s-9" })).toEqual({
      schedule: expect.objectContaining({ id: "s-9", channelId: "room-2", prompt: "签到", at: "2030-01-01T00:00:00.000Z" }),
      runs: [{ occurrenceAt: "o", status: "failed", error: "执行轮次失败" }],
      nextCursor: null,
    });
    store.find.mockRejectedValue(reject("schedule_not_found", "schedule zz not found"));
    expect(await execute(listTool, { id: "zz" })).toMatchObject({ error: { code: "schedule_not_found" } });
  });

  it("changes another conversation's schedule where it lives", async () => {
    const store = createStoreDouble();
    const there = { ...scope, channelId: "room-2" };
    store.find.mockResolvedValue({ schedule: makeSchedule({ id: "s-9", channelId: "room-2" }), scope: there });
    store.update.mockResolvedValue(makeSchedule({ id: "s-9", channelId: "room-2", title: "早报" }));
    store.pause.mockResolvedValue(makeSchedule({ id: "s-9", channelId: "room-2", title: "早报", state: "paused" }));
    const [, , updateTool] = createTools(store);
    await execute(updateTool, { id: "s-9", title: "早报", state: "paused" });
    expect(store.update).toHaveBeenCalledWith(there, "s-9", { title: "早报" });
    expect(store.pause).toHaveBeenCalledWith(there, "s-9");
  });

  it("create persists a once schedule through the captured scope and returns its projection", async () => {
    const store = createStoreDouble();
    store.create.mockResolvedValue(makeSchedule());
    const [createTool] = createTools(store);
    const result = await execute(createTool, { title: "Standup", prompt: "Run the daily standup.", at: "2030-01-01T00:00:00.000Z" });
    expect(store.create).toHaveBeenCalledWith(scope, { title: "Standup", prompt: "Run the daily standup.", kind: "once", at: "2030-01-01T00:00:00.000Z" }, []);
    expect(result).toEqual({ id: "s-1", title: "Standup", delivery: "channel", kind: "once", state: "enabled", nextRunAt: "2030-01-01T00:00:00.000Z" });
  });

  // Production, 2026-12: an admin's schedule ran for nobody, so the computer refused its runs.
  it("create records the senders of the turn as whoever set the schedule up", async () => {
    const store = createStoreDouble();
    store.create.mockResolvedValue(makeSchedule());
    const [createTool] = createTools(store);
    const message = (id: string, whisper = false) => ({ role: "custom", type: "yesimbot.message", data: { user: { id }, ...(whisper ? { whisper } : {}) } });
    await createTool.execute!({ title: "Standup", prompt: "Run the daily standup.", at: "2030-01-01T00:00:00.000Z" }, {
      messages: [message("admin-1"), message("admin-1"), message("owner", true), { role: "custom", type: "yesimbot.event", data: {} }],
    } as never);
    expect(store.create).toHaveBeenCalledWith(scope, expect.anything(), ["admin-1"]);
  });

  it("create maps a cron input to a recurring schedule", async () => {
    const store = createStoreDouble();
    store.create.mockResolvedValue(makeSchedule({ kind: "cron", cron: "0 9 * * 1" }));
    const [createTool] = createTools(store);
    const result = await execute(createTool, { title: "Standup", prompt: "Run the daily standup.", cron: "0 9 * * 1" });
    expect(store.create).toHaveBeenCalledWith(scope, { title: "Standup", prompt: "Run the daily standup.", kind: "cron", cron: "0 9 * * 1" }, []);
    expect(result).toEqual({ id: "s-1", title: "Standup", delivery: "channel", kind: "cron", state: "enabled", nextRunAt: "2030-01-01T00:00:00.000Z" });
  });

  it("create persists silent delivery and exposes it in the projection", async () => {
    const store = createStoreDouble();
    store.create.mockResolvedValue(makeSchedule({ delivery: "silent" }));
    const [createTool] = createTools(store);
    const result = await execute(createTool, {
      title: "Memory maintenance",
      prompt: "Update memory without replying.",
      delivery: "silent",
      cron: "0 0 * * *",
    });
    expect(store.create).toHaveBeenCalledWith(
      scope,
      {
        title: "Memory maintenance",
        prompt: "Update memory without replying.",
        delivery: "silent",
        kind: "cron",
        cron: "0 0 * * *",
      },
      [],
    );
    expect(result).toMatchObject({ id: "s-1", delivery: "silent" });
  });

  it("list returns compact projections for the captured scope", async () => {
    const store = createStoreDouble();
    store.list.mockResolvedValue([
      makeSchedule(),
      makeSchedule({
        id: "s-2",
        title: "Digest",
        kind: "cron",
        cron: "0 9 * * 1",
        nextRunAt: "2030-01-02T00:00:00.000Z",
        lastResult: { occurrenceAt: "2030-01-01T00:00:00.000Z", status: "accepted", finishedAt: "2030-01-01T00:00:01.000Z" },
      }),
    ]);
    const [, listTool] = createTools(store);
    const result = (await execute(listTool, {})) as ScheduleProjection[];
    expect(store.list).toHaveBeenCalledWith(scope);
    expect(result).toEqual([
      { id: "s-1", title: "Standup", delivery: "channel", kind: "once", state: "enabled", nextRunAt: "2030-01-01T00:00:00.000Z" },
      {
        id: "s-2",
        title: "Digest",
        delivery: "channel",
        kind: "cron",
        state: "enabled",
        nextRunAt: "2030-01-02T00:00:00.000Z",
        lastResult: { occurrenceAt: "2030-01-01T00:00:00.000Z", status: "accepted", finishedAt: "2030-01-01T00:00:01.000Z" },
      },
    ]);
  });

  it("update routes a title replacement through the captured scope", async () => {
    const store = createStoreDouble();
    store.update.mockResolvedValue(makeSchedule({ title: "New title" }));
    const [, , updateTool] = createTools(store);
    const result = await execute(updateTool, { id: "s-1", title: "New title" });
    expect(store.update).toHaveBeenCalledWith(scope, "s-1", { title: "New title" });
    expect(result).toEqual({ id: "s-1", title: "New title", delivery: "channel", kind: "once", state: "enabled", nextRunAt: "2030-01-01T00:00:00.000Z" });
  });

  it("update routes a cron rule replacement through the captured scope", async () => {
    const store = createStoreDouble();
    store.update.mockResolvedValue(makeSchedule({ kind: "cron", cron: "0 9 * * 1" }));
    const [, , updateTool] = createTools(store);
    const result = await execute(updateTool, { id: "s-1", cron: "0 9 * * 1" });
    expect(store.update).toHaveBeenCalledWith(scope, "s-1", { kind: "cron", cron: "0 9 * * 1" });
    expect(result).toEqual({ id: "s-1", title: "Standup", delivery: "channel", kind: "cron", state: "enabled", nextRunAt: "2030-01-01T00:00:00.000Z" });
  });

  it("update changes delivery without replacing the schedule rule", async () => {
    const store = createStoreDouble();
    store.update.mockResolvedValue(makeSchedule({ delivery: "silent" }));
    const [, , updateTool] = createTools(store);
    const result = await execute(updateTool, { id: "s-1", delivery: "silent" });
    expect(store.update).toHaveBeenCalledWith(scope, "s-1", { delivery: "silent" });
    expect(result).toMatchObject({ id: "s-1", delivery: "silent" });
  });

  it.each([
    ["paused", "pause"],
    ["enabled", "resume"],
    ["cancelled", "cancel"],
  ] as const)("state %s calls the store with the captured scope", async (state, method) => {
    const store = createStoreDouble();
    store[method].mockResolvedValue(makeSchedule({ state }));
    const [, , updateTool] = createTools(store);
    const result = await execute(updateTool, { id: "s-1", state });
    expect(store.update).not.toHaveBeenCalled();
    expect(store[method]).toHaveBeenCalledWith(scope, "s-1");
    expect(result).toEqual({ id: "s-1", title: "Standup", delivery: "channel", kind: "once", state, nextRunAt: "2030-01-01T00:00:00.000Z" });
  });

  it("applies the other fields first, then the state", async () => {
    const store = createStoreDouble();
    store.update.mockResolvedValue(makeSchedule({ state: "paused", at: "2031-01-01T00:00:00.000Z" }));
    store.resume.mockResolvedValue(makeSchedule({ state: "enabled", at: "2031-01-01T00:00:00.000Z" }));
    const [, , updateTool] = createTools(store);
    await execute(updateTool, { id: "s-1", at: "2031-01-01T00:00:00Z", state: "enabled" });
    expect(store.update).toHaveBeenCalledWith(scope, "s-1", { kind: "once", at: "2031-01-01T00:00:00Z" });
    expect(store.resume).toHaveBeenCalledWith(scope, "s-1");
    expect(store.update.mock.invocationCallOrder[0]).toBeLessThan(store.resume.mock.invocationCallOrder[0]!);
  });

  it("skips the state change when an update already left the task in that state", async () => {
    const store = createStoreDouble();
    store.update.mockResolvedValue(makeSchedule({ title: "新标题" }));
    const [, , updateTool] = createTools(store);
    expect(await execute(updateTool, { id: "s-1", title: "新标题", state: "enabled" })).toMatchObject({ title: "新标题", state: "enabled" });
    expect(store.resume).not.toHaveBeenCalled();
  });

  it("reports a refused state change after the fields were written as partial", async () => {
    const store = createStoreDouble();
    store.update.mockResolvedValue(makeSchedule({ title: "新标题", state: "cancelled" }));
    store.resume.mockRejectedValue(reject("invalid_schedule_state", "not paused"));
    const [, , updateTool] = createTools(store);
    expect(await execute(updateTool, { id: "s-1", title: "新标题", state: "enabled" })).toMatchObject({
      ok: false,
      executionStatus: "partial",
      changed: true,
      error: { code: "invalid_schedule_state" },
      schedule: { title: "新标题" },
    });
  });
});
