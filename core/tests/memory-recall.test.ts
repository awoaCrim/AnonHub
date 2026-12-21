import { systemClock } from "@yesimbot/foundation";
import { describe, expect, it, vi } from "vitest";

import { createChannelTools } from "../src/memory/plugin.js";
import type { EvidenceStore } from "../src/memory/store/evidence.js";
import type { MemoryStore } from "../src/memory/store/memory.js";
import type { MemoryQuery, MemoryScope } from "../src/memory/types.js";

const channel = { type: "guild", platform: "test", channelId: "room", guildId: "room" } as const;

function store(rows: Array<Record<string, unknown>>) {
  const queryVisible = vi.fn(async (_context: unknown, userIds: readonly string[], query: MemoryQuery) =>
    rows
      .filter((row) => row.scope !== "user" || userIds.includes(row.userId as string))
      .filter((row) => !query.scopes || query.scopes.includes(row.scope as MemoryScope))
      .map((row) => ({ ...row })),
  );
  return {
    store: {
      queryVisible,
      touch: async (ids: readonly string[]) => {
        for (const row of rows) if (ids.includes(row.id as string)) row.accessCount = Number(row.accessCount) + 1;
      },
    } as unknown as MemoryStore,
    queryVisible,
  };
}

function recallTool(rows: Array<Record<string, unknown>>) {
  const { store: memoryStore, queryVisible } = store(rows);
  const tools = createChannelTools(channel, memoryStore, { attachments: async () => [] } as unknown as EvidenceStore, {
    clock: systemClock(),
    evidenceCount: async () => 0,
    readConversation: async () => [],
    search: async () => ({ answer: "", memories: [], unresolved: [] }),
  });
  return { tool: tools.find((entry) => entry.name === "recall")!, queryVisible };
}

describe("recall tool", () => {
  it("limits user memory to participants in the current turn and returns projections only", async () => {
    const rows = [
      { id: "channel", type: "fact", content: "channel fact", scope: "channel", importance: 1, confidence: 1, updatedAt: 0, accessCount: 0 },
      { id: "alice", type: "fact", content: "alice fact", scope: "user", userId: "alice", importance: 1, confidence: 1, updatedAt: 0, accessCount: 0 },
      { id: "bob", type: "fact", content: "bob fact", scope: "user", userId: "bob", importance: 1, confidence: 1, updatedAt: 0, accessCount: 0 },
    ];
    const { tool } = recallTool(rows);

    const result = await tool.execute({ limit: 10 }, { messages: [{ role: "custom", type: "yesimbot.message", data: { user: { id: "alice" } } }] } as never);

    expect(result).toMatchObject({
      memories: [
        { id: "channel", evidenceCount: 0 },
        { id: "alice", evidenceCount: 0 },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("bob");
    expect(result).not.toHaveProperty("semanticUsed");
  });

  it("offers no semantic switch: the store decides how to match", async () => {
    const rows = [{ id: "shared", type: "fact", content: "fact", scope: "shared", importance: 1, confidence: 1, updatedAt: 0, accessCount: 0 }];
    const { tool, queryVisible } = recallTool(rows);

    expect(JSON.stringify(tool.inputSchema)).not.toContain("semantic");
    await tool.execute({ query: "coffee beans" }, { messages: [] } as never);
    expect(queryVisible.mock.calls.at(-1)?.[2]).toEqual({ query: "coffee beans", tags: undefined, types: undefined, scopes: undefined, limit: undefined });
  });
});
