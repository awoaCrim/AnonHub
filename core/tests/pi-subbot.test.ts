import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { AssistantEntry, createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { obj, str } from "@earendil-works/pi-schema";
import type { AgentPlugin, AgentTool } from "@yesimbot/agent-runtime";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod/v4";

import { coreModelProvider, CORE_PROVIDER } from "../src/pi/models.js";
import { coreTools } from "../src/pi/tools.js";

const context = BACKGROUND_CONTEXT;
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };

function stream(parts: LanguageModelV3StreamPart[]) {
  return { stream: new ReadableStream<LanguageModelV3StreamPart>({ start: (c) => (parts.forEach((p) => c.enqueue(p)), c.close()) }) };
}

describe("子 bot on pi-durable", () => {
  it("runs a codemode script that calls Core's tools through Core's model", async () => {
    const calls: LanguageModelV3CallOptions[] = [];
    const answers = [
      stream([
        { type: "tool-input-start", id: "c1", toolName: "codemode" },
        { type: "tool-input-delta", id: "c1", delta: "" },
        {
          type: "tool-call",
          toolCallId: "c1",
          toolName: "codemode",
          input: JSON.stringify({ code: "const a = await tools.echo({ text: 'hi' }); return a + '!';" }),
        },
        { type: "finish", usage, finishReason: { unified: "tool-calls", raw: "tool_calls" } },
      ]),
      stream([
        { type: "text-start", id: "t" },
        { type: "text-delta", id: "t", delta: "done" },
        { type: "text-end", id: "t" },
        { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
      ]),
    ];
    const language = new MockLanguageModelV3({
      doStream: async (options) => {
        calls.push(options);
        return answers.shift()!;
      },
    });
    const models = createModels();
    models.setProvider(
      coreModelProvider(
        { models: () => [{ id: "test/model", contextWindow: 128000, maxTokens: 8000, images: false }], resolve: () => language },
        await import("@earendil-works/pi-ai"),
      ),
    );
    const echoed: string[] = [];
    const echo = defineTool({
      name: "echo",
      description: "Echo the text",
      parameters: obj({ text: str() }),
      execute: async (args) => {
        echoed.push(args.text);
        return { output: [{ type: "text", text: args.text.toUpperCase() }] };
      },
    });
    const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
    const codemode = createCodemodeExtension({ sandbox, models: false });
    const registry = createRegistry();
    registry.install(defineExtension({ name: "core", tools: [echo] }));
    registry.install(codemode);
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
    try {
      const root = await harness.root(context, { agent: { model: { provider: CORE_PROVIDER, modelId: "test/model" } } });
      const tool = codemode.tools!.find((t) => t.name === "codemode")!;
      await root.configure({ modelTools: [tool] }, context);
      const settled = await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
      expect(settled.status).toBe("done");
      expect(echoed).toEqual(["hi"]);
      expect(calls[0]!.tools?.map((t) => t.name)).toEqual(["codemode"]);
      const result = calls[1]!.prompt.find((m) => m.role === "tool");
      expect(JSON.stringify(result)).toContain("HI!");
      if (settled.status === "done" && settled.type === "input") {
        const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
        expect(JSON.stringify(answer)).toContain("done");
      }
    } finally {
      await harness.close(context);
      await sandbox.close();
    }
  }, 30000);

  it("runs Core's tools and plugins behind code mode", async () => {
    const script = [
      "const a = await tools.add({ a: 1 });",
      "let blocked = '';",
      "try { await tools.add({ a: 13 }); } catch (e) { blocked = e.message; }",
      "return JSON.stringify({ sum: a.sum, blocked });",
    ].join("\n");
    const answers = [
      stream([
        { type: "tool-call", toolCallId: "c1", toolName: "codemode", input: JSON.stringify({ code: script }) },
        { type: "finish", usage, finishReason: { unified: "tool-calls", raw: "tool_calls" } },
      ]),
      stream([
        { type: "text-delta", id: "t", delta: "ok" },
        { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
      ]),
    ];
    const prompts: LanguageModelV3CallOptions[] = [];
    const language = new MockLanguageModelV3({ doStream: async (options) => (prompts.push(options), answers.shift()!) });
    const models = createModels();
    models.setProvider(
      coreModelProvider(
        { models: () => [{ id: "test/model", contextWindow: 128000, maxTokens: 8000, images: false }], resolve: () => language },
        await import("@earendil-works/pi-ai"),
      ),
    );
    const runtimes: string[] = [];
    const add: AgentTool = {
      name: "add",
      description: "Add b (default 1) to a",
      inputSchema: z.object({ a: z.number(), b: z.number().default(1) }),
      execute: async ({ a, b }: { a: number; b: number }, context) => (runtimes.push(context.runtime.id), { sum: a + b }),
    };
    const seenModels: unknown[] = [];
    const guard: AgentPlugin = {
      name: "guard",
      // A task's plugins read its model (the computer tools need it for screen coordinates).
      init: (runtime) => void seenModels.push(runtime.getModel()),
      appendSystemPrompt: () => "Be careful.",
      beforeToolCall: (call) => ((call.args as { a: number }).a === 13 ? { type: "block", reason: "unlucky" } : undefined),
    };
    const core = await coreTools("core", { runtimeId: "task-t1", model: language, plugins: [guard], tools: [add], messages: () => [] });
    expect(core.prompt).toBe("Be careful.");
    expect(seenModels).toEqual([language]);
    const sandbox = new CodemodeSandbox({ memoryLimitBytes: 64 * 1024 * 1024 });
    const codemode = createCodemodeExtension({ sandbox, models: false });
    const registry = createRegistry();
    registry.install(core.extension);
    registry.install(codemode);
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
    try {
      const root = await harness.root(context, { agent: { model: { provider: CORE_PROVIDER, modelId: "test/model" } } });
      await root.configure({ modelTools: [codemode.tools!.find((t) => t.name === "codemode")!] }, context);
      const settled = await (await root.submit({ type: "input", content: "go" }, context)).wait(context);
      expect(settled.status).toBe("done");
      expect(runtimes).toEqual(["task-t1"]);
      const result = JSON.stringify(prompts[1]!.prompt.find((m) => m.role === "tool"));
      expect(result).toContain('\\"sum\\":2');
      expect(result).toContain("unlucky");
    } finally {
      await harness.close(context);
      await sandbox.close();
      await core.stop();
    }
  }, 30000);
});
