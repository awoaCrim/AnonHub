import type { AgentTool } from "@yesimbot/agent-runtime";
import { manualClock } from "@yesimbot/foundation";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { backgroundProfile, CONVERSATION_PROFILE } from "../src/agents/profile.js";
import { PinService } from "../src/pins/service.js";
import { PinStore } from "../src/pins/store.js";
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
    const tool = createPinTool(store, "a", clock) as AgentTool<never>;
    const { items } = (await call(tool, { what: "域名续费", state: "等账单" })) as { items: { id: string }[] };
    expect(items).toEqual([
      { id: expect.stringMatching(/^.{8}$/), kind: "todo", what: "域名续费", state: "等账单", updatedAt: "2026-12-22 周二 12:00（UTC+8）" },
    ]);
    expect(await call(tool, { id: items[0]!.id, state: "已付款" })).toMatchObject({ items: [{ kind: "todo", what: "域名续费", state: "已付款" }] });
    expect(await call(tool, { what: "金额都写含税价", kind: "rule" })).toMatchObject({ items: [{ kind: "todo" }, { kind: "rule", state: "" }] });
    expect(store.list("b")).toEqual([]);
    await expect(call(tool, { id: "00000000", done: true })).rejects.toMatchObject({ code: "pin_missing", effect: "none" });
    await expect(call(createPinTool(store, "b", clock) as AgentTool<never>, { id: items[0]!.id, done: true })).rejects.toMatchObject({ code: "pin_missing" });
    expect(await call(tool, { id: items[0]!.id, done: true })).toMatchObject({ items: [{ kind: "rule" }] });
  });

  it("lists without arguments, and refuses a change that names nothing", () => {
    const schema = createPinTool(new PinStore(clock), "a", clock).inputSchema as { safeParse(value: unknown): { success: boolean } };
    expect(schema.safeParse({}).success).toBe(true);
    for (const input of [{ done: true }, { state: "x" }, { kind: "rule" }, { what: "x", kind: "untold" }]) expect(schema.safeParse(input).success).toBe(false);
  });
});

describe("the pinned list in a conversation", () => {
  const service = new PinService({
    host: { agent: { use: () => () => {} }, identity: { conversation: async () => ({ platform: "web", kind: "direct" }) } } as never,
    clock,
  });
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
