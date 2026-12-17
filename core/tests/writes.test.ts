import { expect, it } from "vitest";

import { writesAllowedByRule, writeToolsOffered } from "../src/tools/writes.js";

const group = { platform: "onebot", type: "guild" as const, channelId: "room" };

it("offers write tools in the web chat, every direct chat and a group whose rule allows them; other groups only read", () => {
  const allowed = [{ platform: "onebot", channelId: "room", skipSensitiveCheck: true }];
  expect(writeToolsOffered({ platform: "web", type: "direct", channelId: "owner" }, [])).toBe(true);
  expect(writeToolsOffered({ platform: "onebot", type: "direct", channelId: "private:anyone" }, [])).toBe(true);
  expect(writeToolsOffered({ platform: "wechat-bridge", type: "direct", channelId: "wxid" }, undefined)).toBe(true);
  expect(writeToolsOffered(group, allowed)).toBe(true);
  expect(writeToolsOffered(group, [{ platform: "onebot", channelId: "room" }])).toBe(false);
  expect(writeToolsOffered({ ...group, channelId: "other" }, allowed)).toBe(false);
});

it("matches a rule by platform, channel and chat kind, with * for any", () => {
  expect(writesAllowedByRule(group, [{ platform: "*", channelId: "*", skipSensitiveCheck: true }])).toBe(true);
  expect(writesAllowedByRule(group, [{ platform: "onebot", channelId: "room", isDirect: true, skipSensitiveCheck: true }])).toBe(false);
  expect(writesAllowedByRule(group, [{ platform: "telegram", channelId: "room", skipSensitiveCheck: true }])).toBe(false);
  expect(writesAllowedByRule(group, undefined)).toBe(false);
});
