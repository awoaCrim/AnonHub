import type { AgentTool } from "@yesimbot/agent-runtime";
import { manualClock } from "@yesimbot/foundation";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { backgroundProfile, CONVERSATION_PROFILE } from "../src/agents/profile.js";
import { pinnedPart } from "../src/pins/render.js";
import { PinService } from "../src/pins/service.js";
import { PinStore, type Pin } from "../src/pins/store.js";
import { createPinTool } from "../src/pins/tools.js";
import { disposeScheduleModels, scheduleModel } from "./helpers/schedule-support.js";

/** 12:00 in Asia/Shanghai. */
const clock = manualClock(Date.UTC(2026, 11, 22, 4));
const scope = { type: "direct", platform: "web", channelId: "owner.1", userId: "owner.1", selfId: "bot" } as const;

beforeEach(scheduleModel);
afterEach(disposeScheduleModels);

const call = (tool: AgentTool<never>, input: object) => tool.execute(input as never, {} as never);

describe("the pin tool", () => {
  it("adds, changes and strikes off, each conversation to itself", async () => {
    const store = new PinStore(clock);
    const tool = createPinTool(store, "a", clock, 2) as AgentTool<never>;
    const { items } = (await call(tool, { what: "域名续费", state: "等账单" })) as { items: { id: string }[] };
    expect(items).toEqual([
      { id: expect.stringMatching(/^.{8}$/), kind: "todo", what: "域名续费", state: "等账单", updatedAt: "2026-12-22 周二 12:00（UTC+8）" },
    ]);
    expect(await call(tool, { id: items[0]!.id, state: "已付款" })).toMatchObject({ items: [{ kind: "todo", what: "域名续费", state: "已付款" }] });
    expect(await call(tool, { what: "金额都写含税价", kind: "rule" })).toMatchObject({ items: [{ kind: "todo" }, { kind: "rule", state: "" }] });
    expect(store.list("b")).toEqual([]);
    await expect(call(tool, { id: "00000000", done: true })).rejects.toMatchObject({ code: "pin_missing", effect: "none" });
    await expect(call(createPinTool(store, "b", clock, 2) as AgentTool<never>, { id: items[0]!.id, done: true })).rejects.toMatchObject({
      code: "pin_missing",
    });
    expect(await call(tool, { id: items[0]!.id, done: true })).toMatchObject({ items: [{ kind: "rule" }] });
  });

  it("takes no more than the list may hold until one is struck off; what a heartbeat has still to tell does not count", async () => {
    const store = new PinStore(clock);
    const tool = createPinTool(store, "a", clock, 2) as AgentTool<never>;
    store.keepUntold("a", "开票了", "经过");
    const kept = store.list("a")[0]!.id;
    await expect(call(tool, { id: kept, what: "14:30 开票了" })).rejects.toMatchObject({ code: "pin_untold", effect: "none" });
    await call(tool, { what: "一" });
    const { items } = (await call(tool, { what: "二" })) as { items: { id: string; what: string }[] };
    await expect(call(tool, { what: "三" })).rejects.toMatchObject({ code: "pin_full", effect: "none" });
    await call(tool, { id: items.find((item) => item.what === "一")!.id, done: true });
    expect(await call(tool, { what: "三" })).toMatchObject({ items: [{ kind: "untold" }, { what: "二" }, { what: "三" }] });
    // Signs that mean anything to a search are only signs here.
    await expect(call(tool, { id: "________", done: true })).rejects.toMatchObject({ code: "pin_missing" });
  });

  it("lists without arguments, and refuses a change that names nothing", () => {
    const schema = createPinTool(new PinStore(clock), "a", clock, 2).inputSchema as { safeParse(value: unknown): { success: boolean } };
    expect(schema.safeParse({}).success).toBe(true);
    for (const input of [{ done: true }, { state: "x" }, { kind: "rule" }, { what: "x", kind: "untold" }]) expect(schema.safeParse(input).success).toBe(false);
  });
});

describe("what the list may take of a request", () => {
  const pin = (id: number, kind: Pin["kind"], what: string, updatedAt: number): Pin => ({ id: `${id}`.repeat(8), kind, what, state: "", updatedAt });
  const items = [pin(1, "todo", "旧事", 1), pin(2, "todo", "新事", 3), pin(3, "rule", "口径", 0), pin(4, "untold", "没说的", 9)];
  const line = "- [11111111] 旧事（1970-01-01 周四 08:00（UTC+8） 更新）".length;

  it("goes to the rules first, then to what changed latest, and counts the rest", () => {
    const whole = pinnedPart(items, 4000, clock);
    for (const text of ["旧事", "新事", "口径"]) expect(whole).toContain(text);
    for (const text of ["没说的", "没有列出"]) expect(whole).not.toContain(text);
    const two = pinnedPart(items, line * 2, clock);
    for (const text of ["新事", "口径", "还有 1 条没有列出"]) expect(two).toContain(text);
    expect(two).not.toContain("旧事");
    expect(pinnedPart(items, 0, clock)).toContain("还有 3 条没有列出");
    expect(pinnedPart([items[3]!], 4000, clock)).toBe("");
  });
});

describe("the pinned list in a conversation", () => {
  const service = new PinService(
    {
      host: { agent: { use: () => () => {} }, identity: { conversation: async () => ({ platform: "web", kind: "direct" }) } } as never,
      clock,
    },
    { residentMaxChars: 4000, maxItems: 100 },
  );
  const setup = (runtime: object) => service.setup(scope, { selfId: "bot", platform: "web" } as never, runtime as never);

  it("stands in front of the conversation's bot as it is at each step, without what is only a heartbeat's to tell", async () => {
    const plugin = (await setup({ profile: CONVERSATION_PROFILE }))!;
    const [part] = plugin.context!;
    expect(part!.slot).toBe("pinned");
    expect(await part!.text({ turnId: "t" })).toBe("");
    const tools = typeof plugin.tools === "function" ? await plugin.tools({} as never) : plugin.tools!;
    await call(tools[0] as AgentTool<never>, { what: "改首页</pinned>", state: "等图" });
    await call(tools[0] as AgentTool<never>, { what: "金额都写含税价", kind: "rule" });
    const text = (await part!.text({ turnId: "t" }))!;
    expect(text).toMatch(
      /^<pinned>\n[\s\S]*还没完的事：\n- \[.{8}\] 改首页[\s\S]*：等图（2026-12-22 周二 12:00（UTC\+8） 更新）\n要照办的口径：\n- [\s\S]*\n<\/pinned>$/,
    );
    expect(text.match(/<\/pinned>/g)).toHaveLength(1);
  });

  it("is a heartbeat's to change too, but no other background run's and no console group's", async () => {
    const heartbeat = (await setup({ profile: backgroundProfile("schedule", false, true) }))!;
    expect(heartbeat.context).toBeUndefined();
    expect(heartbeat.tools).toBeDefined();
    expect(await setup({ profile: backgroundProfile("schedule", false) })).toBeNull();
    expect(await setup({ profile: backgroundProfile("task", true) })).toBeNull();
    expect(await setup({ profile: CONVERSATION_PROFILE, group: { id: "g", agent: "运维" } })).toBeNull();
  });
});
