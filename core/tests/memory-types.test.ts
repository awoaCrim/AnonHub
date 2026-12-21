import { describe, expect, it } from "vitest";

import { retentionScore, type Memory } from "../src/memory/types.js";

function memory(overrides: Partial<Memory> = {}): Memory {
  return {
    id: "memory-1",
    content: "Alice prefers tea",
    scope: "user",
    platform: "test",
    userId: "alice",
    importance: 0.8,
    confidence: 0.9,
    tags: ["preference"],
    status: "active",
    createdAt: 0,
    updatedAt: 60_000,
    lastAccessedAt: 0,
    accessCount: 3,
    ...overrides,
  };
}

describe("memory types", () => {
  it("decays by age and caps access frequency", () => {
    expect(retentionScore(memory({ importance: 0.8, lastAccessedAt: 0, accessCount: 0 }), 90 * 24 * 60 * 60 * 1_000, 90)).toBeCloseTo(0.4);
    expect(retentionScore(memory({ importance: 0.8, lastAccessedAt: 0, accessCount: 10_000 }), 0, 90)).toBeCloseTo(1.6);
  });
});
