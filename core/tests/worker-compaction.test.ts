import { AgentRequestProjection, type AgentModelRequestContext } from "@yesimbot/agent-runtime";
import type { ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";

import { DEFAULT_CONTEXT_WINDOW } from "../src/models/config.js";
import {
  compactionRequest,
  compactionSettings,
  DEFAULT_COMPACTION,
  idleDue,
  parseCompaction,
  workerCompaction,
  workerWindow,
  type CompactionState,
} from "../src/tasks/compaction.js";

function request(messages: readonly ModelMessage[], projection?: AgentRequestProjection): AgentModelRequestContext {
  return {
    model: new MockLanguageModelV3(),
    system: "Execute only the delegated task.",
    messages,
    tools: {},
    currentMessageIds: ["request"],
    turnId: "turn",
    stepNumber: 0,
    signal: new AbortController().signal,
    ...(projection ? { projection } : {}),
    rebuildMessages: async () => messages,
  };
}

/** Stored messages, each registered as the entry of its own index, the way the runtime registers history. */
function stored(projection: AgentRequestProjection, messages: ModelMessage[]): ModelMessage[] {
  messages.forEach((message, index) => projection.register(message, { kind: "history", sourceEntryIds: [`entry-${index}`] }));
  return messages;
}

const step = (index: number, size: number): ModelMessage[] => [
  { role: "assistant", content: [{ type: "tool-call", toolCallId: `call-${index}`, toolName: "probe", input: {} }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: `call-${index}`, toolName: "probe", output: { type: "text", value: "x".repeat(size) } }] },
];

function compaction(options: { limit?: { context: number; output: number }; state?: CompactionState; idle?: boolean; projection?: AgentRequestProjection }) {
  const projection = options.projection ?? new AgentRequestProjection();
  const summarize = vi.fn(async (older: readonly ModelMessage[]) => `交接：${older.length} 条`);
  const compacted = vi.fn(async (_state: CompactionState) => {});
  const worker = workerCompaction({
    ...(options.limit ? { limit: options.limit } : {}),
    settings: DEFAULT_COMPACTION,
    projection,
    ...(options.state ? { state: options.state } : {}),
    idle: options.idle,
    now: () => 1000,
    summarize,
    compacted,
  });
  return { worker, projection, summarize, compacted };
}

describe("a background bot's compaction", () => {
  it("defaults to 200k for a model of unknown window and takes the settings' defaults", () => {
    expect(workerWindow()).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(workerWindow({ context: 1_000_000, output: 8192 })).toBe(1_000_000);
    expect(compactionSettings(undefined)).toEqual({ reserveTokens: 32768, recentPercent: 25, idleMinutes: 60, idlePercent: 50, lessonsMergeChars: 12000 });
    expect(compactionSettings({ reserveTokens: 10000, idleMinutes: 0 })).toMatchObject({ reserveTokens: 10000, idleMinutes: 0, recentPercent: 25 });
  });

  it("sends a long session whole while more than the reserve is left below the window", async () => {
    const { worker, projection, summarize } = compaction({ limit: { context: 1_000_000, output: 8192 } });
    const messages = stored(projection, [{ role: "user", content: "看日志" }, ...Array.from({ length: 40 }, (_, index) => step(index, 20000)).flat()]);
    expect(await worker.guard(request(messages, projection))).toBe(messages);
    worker.observe(900_000);
    expect(await worker.guard(request(messages, projection))).toBe(messages);
    expect(summarize).not.toHaveBeenCalled();
  });

  it("compacts once the window minus the input is down to the reserve: summary, then the latest messages", async () => {
    const { worker, projection, summarize, compacted } = compaction({ limit: { context: 100_000, output: 8192 } });
    const messages = stored(projection, [{ role: "user", content: "看日志" }, ...Array.from({ length: 20 }, (_, index) => step(index, 8000)).flat()]);
    // About 80K of 100K, new tool text counted at its conservative rate: less than the reserve is left.
    const sent = (await worker.guard(request(messages, projection))) as ModelMessage[];
    expect(summarize).toHaveBeenCalledOnce();
    const older = summarize.mock.calls[0]![0];
    expect(older[0]).toEqual({ role: "user", content: "看日志" });
    // Kept: the latest messages within 25% of the window, starting at a call, never at an orphan result.
    expect(sent[0]).toMatchObject({ role: "user" });
    expect(String((sent[0] as { content: string }).content)).toContain(`交接：${older.length} 条`);
    expect(sent[1]!.role).toBe("assistant");
    expect(sent.length - 1 + older.length).toBe(messages.length);
    expect(sent.at(-1)).toBe(messages.at(-1));
    expect(compacted).toHaveBeenCalledWith({ summary: `交接：${older.length} 条`, keepFrom: `entry-${older.length}`, at: 1000 });
  });

  it("keeps showing a compaction from its stored entry on, the summary first and unchanged", async () => {
    const projection = new AgentRequestProjection();
    const { worker } = compaction({ projection, state: { summary: "之前做到第三步", keepFrom: "kept", at: 5 } });
    const older = { id: "a", role: "user", content: "旧的", timestamp: 1 } as never;
    const kept = { id: "b", role: "user", content: "新的", timestamp: 2 } as never;
    projection.register(older, { kind: "history", sourceEntryIds: ["old"] });
    projection.register(kept, { kind: "history", sourceEntryIds: ["kept"] });
    const first = (await worker.plugin.transformMessages!([older, kept], {} as never)) as { id: string; content: string }[];
    const second = (await worker.plugin.transformMessages!([older, kept], {} as never)) as { id: string; content: string }[];
    expect(first.map((message) => message.id)).toEqual(["compaction-5", "b"]);
    expect(first[0]!.content).toContain("之前做到第三步");
    expect(second[0]).toBe(first[0]);
    // A kept entry not in the history yet (the turn under way): everything stored before it was summarized.
    expect(((await worker.plugin.transformMessages!([older], {} as never)) as { id: string }[]).map((message) => message.id)).toEqual(["compaction-5"]);
  });

  it("compacts an idle session before it carries on, once", async () => {
    const { worker, projection, summarize } = compaction({ limit: { context: 1_000_000, output: 8192 }, idle: true });
    const messages = stored(projection, [{ role: "user", content: "看日志" }, ...step(0, 100), ...step(1, 100)]);
    await worker.guard(request(messages, projection));
    expect(summarize).toHaveBeenCalledOnce();
    await worker.guard(request(messages, projection));
    expect(summarize).toHaveBeenCalledOnce();
    const settings = DEFAULT_COMPACTION;
    expect(idleDue({ followUp: "接着", ranAt: 0, contextFill: 0.6 }, settings, 3_600_000)).toBe(true);
    expect(idleDue({ followUp: "接着", ranAt: 0, contextFill: 0.4 }, settings, 3_600_000)).toBe(false);
    expect(idleDue({ followUp: "接着", ranAt: 0, contextFill: 0.6 }, settings, 3_599_999)).toBe(false);
    expect(idleDue({ ranAt: 0, contextFill: 0.6 }, settings, 3_600_000)).toBe(false);
    expect(idleDue({ followUp: "接着", ranAt: 0, contextFill: 0.6 }, { ...settings, idleMinutes: 0 }, 3_600_000)).toBe(false);
  });

  it("stops a request past the window that nothing older can make room for", async () => {
    const { worker, projection } = compaction({ limit: { context: 20_000, output: 2000 } });
    const messages = stored(projection, [{ role: "user", content: "x".repeat(100_000) }]);
    await expect(worker.guard(request(messages, projection))).rejects.toMatchObject({ code: "task_worker_budget_exceeded" });
  });

  it("asks for a handoff and the lessons rewritten, and reads both back", () => {
    const { prompt } = compactionRequest([{ role: "user", content: "改面板" }], "先登录", true);
    expect(prompt).toContain("改面板");
    expect(prompt).toContain("先登录");
    expect(prompt).toContain("合并重复的、删掉过时的");
    expect(parseCompaction("【交接】做到第二步\n【经验】面板要先登录")).toEqual({ handoff: "做到第二步", lessons: "面板要先登录" });
    expect(parseCompaction("【交接】做到第二步\n【经验】无变化")).toEqual({ handoff: "做到第二步" });
    expect(parseCompaction("只有交接")).toEqual({ handoff: "只有交接" });
  });
});
