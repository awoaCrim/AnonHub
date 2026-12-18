import { describe, expect, it } from "vitest";

import { DEFAULT_CONTEXT_WINDOW } from "../src/models/config.js";
import { compactionRequest, compactionSettings, DEFAULT_COMPACTION, idleDue, parseCompaction, workerWindow } from "../src/tasks/compaction.js";

describe("a background bot's compaction", () => {
  it("defaults to 200k for a model of unknown window and takes the settings' defaults", () => {
    expect(workerWindow()).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(workerWindow({ context: 1_000_000, output: 8192 })).toBe(1_000_000);
    expect(compactionSettings(undefined)).toEqual({ reserveTokens: 32768, recentPercent: 25, idleMinutes: 60, idlePercent: 50, lessonsMergeChars: 12000 });
    expect(compactionSettings({ reserveTokens: 10000, idleMinutes: 0 })).toMatchObject({ reserveTokens: 10000, idleMinutes: 0, recentPercent: 25 });
  });

  it("compacts an idle session before it carries on once it is full enough", () => {
    const settings = DEFAULT_COMPACTION;
    expect(idleDue({ conversation: "c", ranAt: 0, contextFill: 0.6 }, settings, 3_600_000)).toBe(true);
    expect(idleDue({ conversation: "c", ranAt: 0, contextFill: 0.4 }, settings, 3_600_000)).toBe(false);
    expect(idleDue({ conversation: "c", ranAt: 0, contextFill: 0.6 }, settings, 3_599_999)).toBe(false);
    expect(idleDue({ ranAt: 0, contextFill: 0.6 }, settings, 3_600_000)).toBe(false);
    expect(idleDue({ conversation: "c", ranAt: 0, contextFill: 0.6 }, { ...settings, idleMinutes: 0 }, 3_600_000)).toBe(false);
  });

  it("asks for a handoff and the lessons rewritten, and reads both back", () => {
    const { prompt } = compactionRequest("用户：改面板", "先登录", true);
    expect(prompt).toContain("改面板");
    expect(prompt).toContain("先登录");
    expect(prompt).toContain("合并重复的、删掉过时的");
    expect(parseCompaction("【交接】做到第二步\n【经验】面板要先登录")).toEqual({ handoff: "做到第二步", lessons: "面板要先登录" });
    expect(parseCompaction("【交接】做到第二步\n【经验】无变化")).toEqual({ handoff: "做到第二步" });
    expect(parseCompaction("只有交接")).toEqual({ handoff: "只有交接" });
  });
});
