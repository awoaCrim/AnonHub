import { expect, it } from "vitest";

import { isOwnerConversation } from "../src/channels/owner.js";

const accounts = [{ platform: "onebot", userId: "10001" }];

it("takes the web chat and the private chats of registered accounts for the owner's, and never a group", () => {
  const direct = { type: "direct", platform: "onebot", userId: "10001" } as const;
  expect(isOwnerConversation({ type: "direct", platform: "web", userId: "owner" }, [])).toBe(true);
  expect(isOwnerConversation(direct, accounts)).toBe(true);
  expect(isOwnerConversation(direct, [])).toBe(false);
  expect(isOwnerConversation({ ...direct, userId: "10002" }, accounts)).toBe(false);
  // The same number on another platform is somebody else.
  expect(isOwnerConversation({ ...direct, platform: "xiaoheihe" }, accounts)).toBe(false);
  expect(isOwnerConversation({ type: "guild", platform: "onebot", userId: "10001" }, accounts)).toBe(false);
});
