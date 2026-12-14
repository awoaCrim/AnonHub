import type { LanguageModelV3, LanguageModelV3Prompt } from "@ai-sdk/provider";
import { modelDiagnosticId, withModelRequestContext } from "@yesimbot/agent-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

import { reasoningRoute } from "../src/reasoning-origin.js";
import { registerWith } from "./register.js";

afterEach(() => vi.unstubAllGlobals());

function registeredModel(format: "chat" | "responses", model: Record<string, unknown>) {
  const register = vi.fn(() => () => undefined);
  registerWith({ id: "relay", apiKey: "test", baseURL: "https://fixture.invalid/v1", format, chatModels: [model], embeddingModels: [] }, register as never);
  return (register.mock.calls[0]![0] as { chat(id: string): LanguageModelV3 }).chat(String(model.id));
}

async function captured(model: LanguageModelV3, prompt: LanguageModelV3Prompt): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input, init) => {
      body = JSON.parse(await new Response(init?.body ?? null).text());
      throw new Error("captured request");
    }),
  );
  await expect(model.doStream({ prompt })).rejects.toThrow();
  return body;
}

/** A step after a tool call: the earlier reasoning and the call, as this connection returned them, and the result. */
function afterToolCall(model: string): LanguageModelV3Prompt {
  const yesimbot = {
    connection: "relay",
    protocol: "openai:responses",
    model,
    route: reasoningRoute({ baseURL: "https://fixture.invalid/v1", apiKey: "test" }),
  };
  return [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "", providerOptions: { yesimbot, openai: { itemId: "rs_earlier", reasoningEncryptedContent: "ENCRYPTED" } } },
        {
          type: "tool-call",
          toolCallId: "call_1",
          toolName: "send_message",
          input: { messages: ["ok"] },
          providerOptions: { yesimbot, openai: { itemId: "fc_1" } },
        },
      ],
    },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call_1", toolName: "send_message", output: { type: "json", value: { ok: true } } }] },
  ];
}

describe("Responses requests keep nothing on the server", () => {
  it("sends earlier reasoning encrypted instead of naming it by ID", async () => {
    const body = await captured(
      registeredModel("responses", { id: "relay-reasoner", reasoning: true, thinkingLevel: "medium" }),
      afterToolCall("relay-reasoner"),
    );
    expect(body.store).toBe(false);
    expect(body.include).toContain("reasoning.encrypted_content");
    expect(body.reasoning).toMatchObject({ effort: "medium" });
    const input = body.input as Array<Record<string, unknown>>;
    expect(input.some((item) => item.type === "item_reference")).toBe(false);
    expect(input.find((item) => item.type === "reasoning")).toMatchObject({ id: "rs_earlier", encrypted_content: "ENCRYPTED" });
  });

  it("does not store a model that is not configured as reasoning either", async () => {
    const body = await captured(registeredModel("responses", { id: "relay-plain" }), afterToolCall("relay-plain"));
    expect(body.store).toBe(false);
    expect((body.input as Array<Record<string, unknown>>).some((item) => item.type === "item_reference")).toBe(false);
  });

  it("leaves Chat Completions requests as they were", async () => {
    const model = registeredModel("chat", { id: "relay-chat" });
    const body = await withModelRequestContext({ sessionId: "conversation-key" }, () => captured(model, afterToolCall("relay-chat")));
    expect(body.store).toBeUndefined();
    expect(body.prompt_cache_key).toBeUndefined();
  });
});

describe("Responses prompt cache key", () => {
  const prompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "hi" }] }];

  it("gives the requests of one conversation one key, a hash of its ID", async () => {
    const model = registeredModel("responses", { id: "relay-plain" });
    const first = await withModelRequestContext({ sessionId: "conversation-a" }, () => captured(model, prompt));
    const again = await withModelRequestContext({ sessionId: "conversation-a" }, () => captured(model, prompt));
    const other = await withModelRequestContext({ sessionId: "conversation-b" }, () => captured(model, prompt));
    expect(first.prompt_cache_key).toBe(modelDiagnosticId("conversation-a"));
    expect(again.prompt_cache_key).toBe(first.prompt_cache_key);
    expect(other.prompt_cache_key).not.toBe(first.prompt_cache_key);
    expect(JSON.stringify(first)).not.toContain("conversation-a");
  });

  it("keys a background task by the task, not by the conversation it came from", async () => {
    const model = registeredModel("responses", { id: "relay-plain" });
    const body = await withModelRequestContext({ sessionId: "conversation-a", taskId: "task-1" }, () => captured(model, prompt));
    expect(body.prompt_cache_key).toBe(modelDiagnosticId("task-1"));
  });

  it("sends no key outside a conversation or task", async () => {
    const body = await captured(registeredModel("responses", { id: "relay-plain" }), prompt);
    expect(body.prompt_cache_key).toBeUndefined();
  });
});

describe("Responses function tools", () => {
  const prompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "hi" }] }];
  const report = {
    type: "function" as const,
    name: "task_report",
    inputSchema: { type: "object", properties: { result: { type: "string" }, handoff: { type: "string", minLength: 1 } }, required: ["result"] },
  };

  async function sentTools(format: "chat" | "responses", tools: unknown[]) {
    let body: Record<string, unknown> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input, init) => {
        body = JSON.parse(await new Response(init?.body ?? null).text());
        throw new Error("captured request");
      }),
    );
    await expect(registeredModel(format, { id: "relay-tools" }).doStream({ prompt, tools: tools as never })).rejects.toThrow();
    return body.tools as Array<Record<string, unknown>>;
  }

  // Task a8b5688a, 2026-12-14: left to the server, task_report's optional handoff was shown as required.
  it("say they are not strict, so optional fields stay optional", async () => {
    const [tool] = await sentTools("responses", [report]);
    expect(tool).toMatchObject({ type: "function", name: "task_report", strict: false });
    expect((tool!.parameters as { required: string[] }).required).toEqual(["result"]);
  });

  it("keep a strict mode a tool sets itself", async () => {
    const [tool] = await sentTools("responses", [{ ...report, strict: true }]);
    expect(tool!.strict).toBe(true);
  });

  it("leave Chat Completions tools as they were", async () => {
    const [tool] = await sentTools("chat", [report]);
    expect((tool!.function as Record<string, unknown>).strict).toBeUndefined();
  });
});
