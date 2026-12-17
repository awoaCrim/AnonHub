import { describe, expect, it } from "vitest";

import { conversationKey, workspaceOwnerKey, type ConversationIdentity } from "../src/index.js";

const conversation: ConversationIdentity = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  botId: "bot-a",
  platform: "wechat",
  kind: "direct",
  conversationId: "user-a",
};

describe("canonical identity", () => {
  it("separates tenants, bots, chat kinds, parents and opaque IDs without delimiter collisions", () => {
    const variants = [
      conversation,
      { ...conversation, tenantId: "22222222-2222-4222-8222-222222222222" },
      { ...conversation, botId: "bot-b" },
      { ...conversation, kind: "group" as const },
      { ...conversation, parentId: "parent" },
    ];
    expect(new Set(variants.map(conversationKey)).size).toBe(variants.length);
    expect(conversationKey({ ...conversation, botId: "a:b", conversationId: "c" })).not.toBe(
      conversationKey({ ...conversation, botId: "a", conversationId: "b:c" }),
    );
  });
  it("does not collapse personal, conversation and explicit shared spaces", () => {
    expect(workspaceOwnerKey({ kind: "personal", tenantId: conversation.tenantId, platform: "wechat", userId: "user-a" })).not.toBe(
      workspaceOwnerKey({ kind: "conversation", conversation }),
    );
    expect(() => workspaceOwnerKey({ kind: "shared", tenantId: conversation.tenantId, spaceId: "../private" })).toThrow();
  });
});
