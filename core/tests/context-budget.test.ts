import { jsonSchema } from "ai";
import { describe, expect, it } from "vitest";

import {
  derivedContextWindow,
  estimateContextBase,
  estimateContextMessage,
  estimateContextValue,
  resolveContextBudget,
} from "../src/runtimes/context-budget.js";

describe("request budget", () => {
  it("uses an explicit model limit as the capacity, reserving output and margin", () => {
    expect(resolveContextBudget({}, { context: 200_000, output: 4000 })).toEqual({
      contextWindow: 200_000,
      outputTokens: 4000,
      marginTokens: 20_000,
      inputTokens: 176_000,
    });
    // A configured trigger is the only length: the model's window no longer counts.
    expect(resolveContextBudget({ triggerTokens: 200_000 }, { context: 131_072, output: 8192 })).toEqual(resolveContextBudget({ triggerTokens: 200_000 }));
    expect(resolveContextBudget({ triggerTokens: 200_000 }, { context: 1_000_000, output: 8192 }).inputTokens).toBe(250_000);
  });
  it("derives capacity from the trigger when no model limit is known", () => {
    // Default trigger 100000: input capacity is ceil(1.25 * trigger), with room for a thinking model's answer on top.
    const standard = resolveContextBudget({});
    expect(standard).toMatchObject({ outputTokens: 32768, inputTokens: 125_000 });
    expect(standard.contextWindow).toBe(derivedContextWindow(100_000));
    expect(standard.contextWindow).toBeGreaterThan(175_000);
    expect(standard.contextWindow).toBeLessThan(176_000);
    expect(standard.contextWindow - standard.outputTokens - standard.marginTokens).toBe(standard.inputTokens);
    expect(resolveContextBudget({ triggerTokens: 100_000 })).toEqual(standard);
    // Minimum trigger 8000: capacity (10000) still clears the trigger, so ordinary summaries fire before emergency.
    const minimum = resolveContextBudget({ triggerTokens: 8000 });
    expect(minimum).toMatchObject({ outputTokens: 32768, inputTokens: 10_000 });
    expect(minimum.contextWindow - minimum.outputTokens - minimum.marginTokens).toBe(10_000);
    // The model entry's own output comes before the default and before the model's known limit.
    expect(resolveContextBudget({}, undefined, 16_000)).toMatchObject({ outputTokens: 16_000, inputTokens: 125_000 });
    expect(resolveContextBudget({}, { context: 200_000, output: 4000 }, 64_000)).toMatchObject({ outputTokens: 64_000, contextWindow: 200_000 });
    for (const trigger of [8000, 8001, 14_000, 50_000, 100_000, 500_000, 1_000_000]) {
      const derived = resolveContextBudget({ triggerTokens: trigger });
      expect(derived.inputTokens).toBe(Math.ceil(trigger * 1.25));
      expect(derived.inputTokens).toBeGreaterThan(trigger);
      // Minimal: one token less of window would fall short.
      const window = derived.contextWindow - 1;
      expect(window - derived.outputTokens - Math.max(1024, Math.ceil(window * 0.1))).toBeLessThan(derived.inputTokens);
    }
  });
  it.each([{ triggerTokens: Infinity }, { triggerTokens: 0 }, { triggerTokens: 1.5 }])("rejects an unusable trigger %j", (config) => {
    expect(() => resolveContextBudget(config)).toThrow("context_budget_invalid");
  });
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
