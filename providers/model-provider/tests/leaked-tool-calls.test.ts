import type { LanguageModelV3, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
import { expect, it } from "vitest";

import { leakedToolCallsMiddleware, parseLeakedCalls } from "../src/leaked-tool-calls.js";

const LEAKED = [
  "\n\n<｜｜DSML｜｜ calls>",
  '<｜｜DSML｜｜ invoke name="task_report">',
  '<｜｜DSML｜｜ parameter name="result" string="true">## 进展\n已备份 `a<b>` 数据库</｜｜DSML｜｜ parameter>',
  '<｜｜DSML｜｜ parameter name="notify" string="false">true</｜｜DSML｜｜ parameter>',
  "</｜｜DSML｜｜ invoke>",
  "</｜｜DSML｜｜ calls>",
].join("\n");
const TOOLS = [{ type: "function" as const, name: "task_report", inputSchema: { type: "object" as const } }];
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const stop = { unified: "stop" as const, raw: "stop" };

function model(text: string, chunks = [text]): LanguageModelV3 {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId: "m",
    supportedUrls: {},
    doGenerate: async () => ({ content: [{ type: "text", text }], finishReason: stop, usage, warnings: [] }),
    doStream: async () => ({
      stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t" });
          for (const delta of chunks) controller.enqueue({ type: "text-delta", id: "t", delta });
          controller.enqueue({ type: "text-end", id: "t" });
          controller.enqueue({ type: "finish", finishReason: stop, usage });
          controller.close();
        },
      }),
    }),
  };
}

const wrapped = (inner: LanguageModelV3) => wrapLanguageModel({ model: inner, middleware: leakedToolCallsMiddleware("p", "m") });
const params = { prompt: [], tools: TOOLS };

async function streamed(inner: LanguageModelV3) {
  const parts: LanguageModelV3StreamPart[] = [];
  const reader = (await wrapped(inner).doStream(params)).stream.getReader();
  for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(next.value);
  const text = parts.flatMap((part) => (part.type === "text-delta" ? [part.delta] : [])).join("");
  return { parts, text, calls: parts.filter((part) => part.type === "tool-call"), finish: parts.find((part) => part.type === "finish") };
}

it("turns a tool call left in the text as DSML markup back into the call", async () => {
  const result = await wrapped(model(`先交报告。${LEAKED}`)).doGenerate(params);
  expect(result.content).toEqual([
    { type: "text", text: "先交报告。" },
    {
      type: "tool-call",
      toolCallId: expect.stringMatching(/^dsml-/),
      toolName: "task_report",
      input: JSON.stringify({ result: "## 进展\n已备份 `a<b>` 数据库", notify: true }),
    },
  ]);
  expect(result.finishReason).toEqual({ unified: "tool-calls", raw: "stop" });
});

it("does the same for a stream, with the markup split anywhere across deltas", async () => {
  const text = `先交报告。${LEAKED}`;
  for (const size of [1, 3, 7, 50]) {
    const chunks = Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, (index + 1) * size));
    const result = await streamed(model(text, chunks));
    expect(result.text).toBe("先交报告。\n\n");
    expect(result.calls).toMatchObject([{ toolName: "task_report", input: JSON.stringify({ result: "## 进展\n已备份 `a<b>` 数据库", notify: true }) }]);
    expect(result.finish).toMatchObject({ finishReason: { unified: "tool-calls" } });
    // The text part still ends before the calls.
    expect(result.parts.findIndex((part) => part.type === "text-end")).toBeLessThan(result.parts.findIndex((part) => part.type === "tool-call"));
  }
});

it("leaves the text alone when the markup names no tool of the request, is cut off, or is not there", async () => {
  expect(parseLeakedCalls(LEAKED, new Set(["other"]))).toBeUndefined();
  expect(parseLeakedCalls(LEAKED.slice(0, -10), new Set(["task_report"]))).toBeUndefined();
  for (const text of ["a < b，没有标记 <", LEAKED.replace("task_report", "rm_rf"), LEAKED.slice(0, -10)]) {
    const result = await streamed(model(text, [...text]));
    expect(result.text).toBe(text);
    expect(result.calls).toEqual([]);
    expect(result.finish).toMatchObject({ finishReason: { unified: "stop" } });
    expect((await wrapped(model(text)).doGenerate(params)).content).toEqual([{ type: "text", text }]);
  }
});

it("accepts the official spelling too", () => {
  const official =
    '<｜DSML｜function_calls>\n<｜DSML｜invoke name="task_report">\n<｜DSML｜parameter name="result" string="true">ok</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>';
  expect(parseLeakedCalls(official, new Set(["task_report"]))?.calls).toEqual([{ toolName: "task_report", input: '{"result":"ok"}' }]);
});
