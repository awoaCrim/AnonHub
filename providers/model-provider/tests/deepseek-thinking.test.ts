import { describe, expect, it } from "vitest";

import { resolveDeepSeekThinking } from "../src/deepseek.js";

describe("DeepSeek thinking settings", () => {
  it("leaves DeepSeek's own default when no model level is configured", () => {
    expect(resolveDeepSeekThinking("deepseek-v4-pro", { id: "deepseek-v4-pro" })).toEqual({
      actualId: "deepseek-v4-pro",
      clamped: false,
      level: undefined,
      options: {},
      requested: undefined,
    });
  });

  it("uses the explicit model level", () => {
    expect(resolveDeepSeekThinking("deepseek-v4-pro", { id: "deepseek-v4-pro", reasoning: true, thinkingLevel: "high" })).toEqual({
      actualId: "deepseek-v4-pro",
      clamped: false,
      level: "high",
      options: { thinking: { type: "enabled" }, reasoningEffort: "high" },
      requested: "high",
    });
  });

  it("disables thinking for off", () => {
    expect(resolveDeepSeekThinking("deepseek-v4-pro", { id: "deepseek-v4-pro", reasoning: true, thinkingLevel: "off" })).toEqual({
      actualId: "deepseek-v4-pro",
      clamped: false,
      level: "off",
      options: { thinking: { type: "disabled" } },
      requested: "off",
    });
  });

  it("clamps a model-declared unsupported level", () => {
    expect(
      resolveDeepSeekThinking("deepseek-v4-pro", { id: "deepseek-v4-pro", reasoning: true, thinkingLevel: "max", thinkingLevelMap: { max: null } }),
    ).toEqual({
      actualId: "deepseek-v4-pro",
      clamped: true,
      level: "high",
      options: { thinking: { type: "enabled" }, reasoningEffort: "high" },
      requested: "max",
    });
  });

  it("treats a trailing :level as part of the model ID", () => {
    expect(resolveDeepSeekThinking("deepseek-v4-pro:high", { id: "deepseek-v4-pro:high" }).actualId).toBe("deepseek-v4-pro:high");
  });
});
