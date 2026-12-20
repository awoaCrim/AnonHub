import { jsonSchema } from "ai";
import { describe, expect, it } from "vitest";

import { estimateContextBase, estimateContextMessage, estimateContextValue } from "../src/runtimes/context-budget.js";

describe("request estimate", () => {
  it("includes UTF-8, framing, system, tool schema and extension arguments", async () => {
    expect(estimateContextValue("中文")).toBe(8);
    expect(estimateContextMessage({ role: "user", content: "中文" })).toBeGreaterThan(32 + 8);
    const empty = await estimateContextBase({ system: [], tools: {}, toolChoice: "auto" });
    const full = await estimateContextBase({
      system: ["system"],
      tools: {
        inspect: {
          description: "details",
          inputSchema: jsonSchema({ type: "object", properties: { value: { type: "string", description: "x".repeat(2000) } } }),
        },
      },
      toolChoice: "auto",
    });
    expect(full - empty).toBeGreaterThan(2000);
  });
  it("does not budget media payloads as text or require an explicit reserve", () => {
    const image = { type: "image", image: new Uint8Array(100_000) };
    expect(estimateContextValue(image)).toBe(estimateContextValue({ type: "image", image: new Uint8Array(1) }));
    expect(() => estimateContextValue(new Uint8Array(10))).toThrow("context_budget_media_unsupported");
    expect(estimateContextValue({ ...image, providerOptions: { extension: "x".repeat(5000) } })).toBeGreaterThan(5000);
  });
});
