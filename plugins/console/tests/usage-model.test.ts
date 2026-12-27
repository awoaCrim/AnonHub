import { expect, it } from "vitest";

import { replyShares, slowReplyDetail } from "../web/src/pages/usage-model";

const parts = { heldMs: 3000, queuedMs: 0, contextMs: 200, modelMs: 60_000, toolsMs: 36_800, sendMs: 0 };

it("names where replies' time went, largest first, without the parts too small to matter", () => {
  expect(replyShares(parts)).toEqual(["模型 60%", "工具 37%", "等消息说完 3%"]);
  expect(replyShares({ heldMs: 0, queuedMs: 0, contextMs: 0, modelMs: 0, toolsMs: 0, sendMs: 0 })).toEqual([]);
});

it("tells a slow reply's long parts and the tool that took most of its time", () => {
  const reply = { ...parts, receivedAt: 0, firstReplyMs: 100_000, slowestTool: { name: "computer_exec", ms: 36_000 } };
  expect(slowReplyDetail(reply, (name) => `<${name}>`)).toBe("模型 1 分 0 秒 · 工具（<computer_exec>）36 秒 · 等消息说完 3 秒");
});
