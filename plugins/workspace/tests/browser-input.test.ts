import { EphemeralImageProjectionStore, type AgentTool } from "@yesimbot/agent-runtime";
import { expect, it, vi } from "vitest";

import { ComputerActivity } from "../../../core/src/computer-activity.js";
import { createWorkspaceComputerTools } from "../src/computer.js";

// Browser uploads, typing into web terminals and the wheel over one region.
const DEVICE = "44444444-4444-4444-8444-444444444444";

function setup(features: string[]) {
  const invoke = vi.fn(async () => ({ status: "succeeded", output: { action: "x", completed: true } }));
  const list = vi.fn(async () => [{ deviceId: DEVICE, capabilities: ["computer.browser"], features }]);
  const tools = createWorkspaceComputerTools(
    { invoke, list, activity: new ComputerActivity() } as never,
    { platform: "web", channelId: "c", type: "direct" } as never,
    { deviceId: DEVICE },
    new EphemeralImageProjectionStore(),
    (name) => name === "computer_browser",
  );
  return { invoke, tool: tools.find((candidate) => candidate.name === "computer_browser") as AgentTool };
}

let calls = 0;
const execution = () => ({ runtime: { id: "r" }, turnId: "t", toolCallId: `call-${++calls}`, messages: [] }) as never;
const inputs = [
  { action: "type", targetId: "tab", text: "ls -la\n" },
  { action: "hotkey", targetId: "tab", keys: "ctrl+c" },
  { action: "scroll", targetId: "tab", x: 300, y: 400, dy: 3 },
  { action: "upload", targetId: "tab", ref: "e4", files: ["out/report.pdf"] },
];

it("sends the new browser actions to a client that announces browser-input", async () => {
  const { invoke, tool } = setup(["browser-input"]);
  for (const input of inputs) await tool.execute!(input, execution());
  expect(invoke.mock.calls.map(([, invocation]) => (invocation as { input: unknown }).input)).toEqual(inputs);
});

it("tells the bot an older client needs an update, without sending anything", async () => {
  const { invoke, tool } = setup(["shell-jobs"]);
  for (const input of inputs)
    expect(await tool.execute!(input, execution())).toMatchObject({
      status: "rejected",
      code: "client_update_required",
      message: expect.stringContaining(input.action),
    });
  expect(invoke).not.toHaveBeenCalled();
});

it("says what is wrong with a new action's input before asking the computer", async () => {
  const { invoke, tool } = setup(["browser-input"]);
  const problem = async (input: Record<string, unknown>) => ((await tool.execute!(input, execution())) as { message?: string }).message;
  expect(await problem({ action: "type", targetId: "tab", text: "" })).toContain("1–4000");
  expect(await problem({ action: "hotkey", targetId: "tab", keys: "ctrl+alt+shift+cmd+c" })).toContain("ctrl+c");
  expect(await problem({ action: "scroll", targetId: "tab", x: 1, y: 1, dy: 0 })).toContain("-50 到 50");
  expect(await problem({ action: "upload", targetId: "tab", ref: "e1", files: [] })).toContain("1–10");
  expect(await problem({ action: "upload", targetId: "tab", ref: "button", files: ["a.txt"] })).toContain("ref");
  expect(await problem({ action: "scroll", targetId: "tab", x: 1, y: 1 })).toContain("缺少 dy");
  expect(invoke).not.toHaveBeenCalled();
});

const drags = [
  { action: "drag", targetId: "tab", ref: "e3", toRef: "e7" },
  { action: "drag", targetId: "tab", x: 10, y: 20, toX: 300, toY: 20 },
  { action: "drag", targetId: "tab", ref: "e3", toX: 300, toY: 20 },
];

it("sends drag to a client that announces browser-drag, and tells an older one to update", async () => {
  const fresh = setup(["browser-drag"]);
  for (const input of drags) await fresh.tool.execute!(input, execution());
  expect(fresh.invoke.mock.calls.map(([, invocation]) => (invocation as { input: unknown }).input)).toEqual(drags);
  const old = setup(["browser-input"]);
  expect(await old.tool.execute!(drags[0]!, execution())).toMatchObject({
    status: "rejected",
    code: "client_update_required",
    message: expect.stringContaining("drag"),
  });
  expect(old.invoke).not.toHaveBeenCalled();
});

it("says what is wrong with a drag's ends before asking the computer", async () => {
  const { invoke, tool } = setup(["browser-drag"]);
  const problem = async (input: Record<string, unknown>) =>
    ((await tool.execute!({ action: "drag", targetId: "tab", ...input }, execution())) as { message?: string }).message;
  expect(await problem({ toRef: "e1" })).toContain("起点");
  expect(await problem({ ref: "e1", x: 1, y: 1, toRef: "e2" })).toContain("起点");
  expect(await problem({ ref: "e1" })).toContain("终点");
  expect(await problem({ ref: "e1", toRef: "button" })).toContain("toRef");
  expect(await problem({ ref: "e1", toRef: "e2", text: "x" })).toContain("不接受 text");
  expect(invoke).not.toHaveBeenCalled();
});

const flows = [
  { action: "open", url: "https://example.test/report" },
  { action: "close", targetId: "tab" },
  { action: "wait", targetId: "tab", ms: 3000, text: "验证通过" },
  { action: "inspect", targetId: "tab", find: "验证", images: true },
  { action: "click", targetId: "tab", ref: "e2", dialog: { accept: true } },
  { action: "click_at", targetId: "tab", x: 5, y: 5, screenshot: false },
  {
    action: "sequence",
    targetId: "tab",
    actions: [
      { action: "click_at", x: 10, y: 10 },
      { action: "wait", ms: 200 },
      { action: "click_at", x: 50, y: 10 },
    ],
  },
];

it("sends tabs, waits, dialog answers and pixel steps to a client that announces browser-flow, and tells an older one to update", async () => {
  const fresh = setup(["browser-flow"]);
  for (const input of flows) await fresh.tool.execute!(input, execution());
  expect(fresh.invoke.mock.calls.map(([, invocation]) => (invocation as { input: unknown }).input)).toEqual(flows);
  const old = setup(["browser-input", "browser-drag"]);
  for (const input of flows) expect(await old.tool.execute!(input, execution())).toMatchObject({ status: "rejected", code: "client_update_required" });
  expect(old.invoke).not.toHaveBeenCalled();
  // What an older client already takes still goes through.
  await old.tool.execute!({ action: "inspect", targetId: "tab" }, execution());
  expect(old.invoke).toHaveBeenCalledTimes(1);
});

it("sends a zoomed screenshot only to a client that announces browser-zoom, and says what is wrong with its region", async () => {
  const zoom = { action: "screenshot", targetId: "tab", region: [10, 10, 110, 60] };
  const fresh = setup(["browser-zoom"]);
  await fresh.tool.execute!(zoom, execution());
  expect((fresh.invoke.mock.calls[0]![1] as { input: unknown }).input).toEqual(zoom);
  const message = async (input: Record<string, unknown>) => ((await fresh.tool.execute!(input, execution())) as { message?: string }).message;
  expect(await message({ ...zoom, region: [10, 10, 110] })).toContain("[x0, y0, x1, y1]");
  expect(await message({ ...zoom, region: [110, 10, 10, 60] })).toContain("要大于");
  expect(await message({ action: "hotkey", targetId: "tab", keys: "ctrl+=" })).toContain("screenshot 带 region");
  const old = setup(["browser-input", "browser-drag", "browser-flow"]);
  expect(await old.tool.execute!(zoom, execution())).toMatchObject({ status: "rejected", code: "client_update_required" });
  expect(old.invoke).not.toHaveBeenCalled();
});

it("says what is wrong with an open, a wait, a dialog answer or a sequence step before asking the computer", async () => {
  const { invoke, tool } = setup(["browser-flow"]);
  const problem = async (input: Record<string, unknown>) => ((await tool.execute!(input, execution())) as { message?: string }).message;
  expect(await problem({ action: "open", url: "about:blank" })).toContain("open 的 url");
  expect(await problem({ action: "wait", targetId: "tab", ms: 60000 })).toContain("100–15000");
  expect(await problem({ action: "click", targetId: "tab", ref: "e1", dialog: { ok: true } })).toContain("accept");
  expect(await problem({ action: "sequence", targetId: "tab", actions: [{ action: "wait", ms: 9000 }] })).toContain("50–5000");
  expect(await problem({ action: "sequence", targetId: "tab", actions: [{ action: "scroll", x: 1, y: 1 }] })).toContain("click_at");
  expect(invoke).not.toHaveBeenCalled();
});
