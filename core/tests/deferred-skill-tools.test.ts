import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { AgentPlugin } from "@yesimbot/agent-runtime";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod/v4";

import { Channel } from "../src/channels/index.js";
import { ChannelRuntime } from "../src/runtimes/channel.js";
import { shortenToolResults } from "../src/runtimes/shortened-results.js";
import { DeferredSkillTools, parametersOnly } from "../src/skills/deferred.js";
import type { ModuleSkill } from "../src/skills/index.js";
import { TestEvents, defaultConfig, defaultMessageRecord } from "./helpers/index.js";

// Owner, 2026-12-25: loading a skill must not change the tool list, which leads every request and its provider cache.
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step();
});

type Call = { tool: string; input?: unknown };
const LONG = "按订单号改收货地址。".repeat(400);
const shop: ModuleSkill = { name: "shop", description: "下单", instructions: "# 下单\n先问清楚。", tools: ["shop_order"] };
const outside: ModuleSkill = { name: "tweets", description: "推文", instructions: "# 推文", tools: ["tweets_get"], external: true };
const order = vi.fn(async () => ({ ok: true }));

async function run(calls: Call[], options: { resident?: boolean; skills?: ModuleSkill[] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "yib-skill-tools-"));
  const channel = new Channel({ type: "guild", platform: "onebot", selfId: "bot", channelId: "room", guildId: "room" }, root);
  await channel.conversation.init();
  const requests: LanguageModelV3CallOptions[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (request) => {
      requests.push(request);
      const call = calls[requests.length - 1] ?? { tool: "finish" };
      const chunks: LanguageModelV3StreamPart[] = [
        { type: "stream-start", warnings: [] },
        { type: "tool-call", toolCallId: `call-${requests.length}`, toolName: call.tool, input: JSON.stringify(call.input ?? {}) },
        {
          type: "finish",
          finishReason: { unified: "tool-calls", raw: "tool-calls" },
          usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
        },
      ];
      return { stream: convertArrayToReadableStream(chunks) };
    },
  });
  const capability = { platforms: ["onebot"], executionKind: "read" as const };
  const plugin: AgentPlugin = {
    name: "fixture",
    tools: [
      {
        name: "shop_order",
        capability,
        description: LONG,
        inputSchema: z.strictObject({ item: z.string().describe("ITEM_PROSE"), size: z.enum(["大", "小"]).optional() }),
        execute: order,
      },
      { name: "tweets_get", capability, description: "TWEET_PROSE", inputSchema: z.strictObject({ id: z.string() }), execute: async () => "tweet" },
    ],
  };
  const runtime = new ChannelRuntime(new TestEvents(), {
    channel,
    bot: { selfId: "bot", platform: "onebot", sendMessage: vi.fn() } as never,
    will: { decide: async () => "trigger", observe: () => {} } as never,
    model,
    readImagePolicy: { mode: "unavailable" },
    config: defaultConfig({ basePath: root, modelRetries: 0 }),
    plugins: [plugin],
    skills: options.skills ?? [shop],
    residentSkillTools: options.resident,
  });
  await runtime.init();
  cleanup.push(async () => {
    await runtime.stop();
    await rm(root, { recursive: true, force: true });
  });
  const result = await runtime.handle(defaultMessageRecord({ platform: "onebot", selfId: "bot", channel: { id: "room", type: 0 }, user: { id: "user" } }));
  if (result.kind !== "run") throw Error("not run");
  await result.done;
  return requests;
}

const listed = (request: LanguageModelV3CallOptions, name: string) => JSON.stringify(request.tools?.find((tool) => tool.name === name));
const read: Call = { tool: "read", input: { uri: "skill://shop/SKILL.md" } };

it("keeps one tool list from the first request to the last, and gives the full definition with the skill", async () => {
  order.mockClear();
  const buy: Call = { tool: "shop_order", input: { item: "咖啡", size: "大" } };
  const requests = await run([buy, read, buy]);
  expect(requests).toHaveLength(4);
  const lists = requests.map((request) => JSON.stringify(request.tools));
  expect(new Set(lists).size).toBe(1);
  // Before the read: what the parameters are, no prose; the call is refused and says where to look.
  expect(listed(requests[0]!, "shop_order")).toContain('"item"');
  expect(listed(requests[0]!, "shop_order")).toContain("大");
  expect(lists[0]).not.toContain("ITEM_PROSE");
  expect(lists[0]).not.toContain("按订单号改收货地址");
  expect(JSON.stringify(requests[1]!.prompt)).toContain("先用 read 读 skill://shop/SKILL.md");
  // The read brings it whole, however long, and the call runs.
  const prompt = JSON.stringify(requests[2]!.prompt);
  expect(prompt).toContain("先问清楚。");
  expect(prompt).toContain(LONG);
  expect(prompt).toContain("ITEM_PROSE");
  expect(order).toHaveBeenCalledOnce();
});

it("still checks a deferred tool's input against its own schema", async () => {
  order.mockClear();
  await run([read, { tool: "shop_order", input: { item: "咖啡", size: "特大" } }]);
  expect(order).not.toHaveBeenCalled();
});

it("has the instance's own skill tools in full in the account holder's chat, and an outside server's behind the skill", async () => {
  order.mockClear();
  const requests = await run(
    [
      { tool: "shop_order", input: { item: "咖啡" } },
      { tool: "tweets_get", input: { id: "1" } },
    ],
    { resident: true, skills: [shop, outside] },
  );
  expect(listed(requests[0]!, "shop_order")).toContain("ITEM_PROSE");
  expect(order).toHaveBeenCalledOnce();
  expect(listed(requests[0]!, "tweets_get")).not.toContain("TWEET_PROSE");
  expect(JSON.stringify(requests[2]!.prompt)).toContain("先用 read 读 skill://tweets/SKILL.md");
});

it("asks for the skill again once a summary has replaced the read, and never shortens the read itself", async () => {
  const tools = new DeferredSkillTools([shop], false);
  const [gate, compact] = tools.plugins();
  compact!.extendTools!([{ name: "shop_order", description: "ORDER", inputSchema: z.object({}), execute: order } as never], {} as never);
  const skill = tools.skills[0] as ModuleSkill;
  const text = await (skill.instructions as () => Promise<string>)();
  const messages = [
    { role: "assistant" as const, content: [{ type: "tool-call" as const, toolCallId: "r", toolName: "read", input: { uri: "skill://shop/SKILL.md" } }] },
    {
      role: "tool" as const,
      content: [
        {
          type: "tool-result" as const,
          toolCallId: "r",
          toolName: "read",
          output: { type: "json" as const, value: { uri: "skill://shop/SKILL.md", text: text + "。".repeat(3000) } },
        },
      ],
    },
  ];
  const call = () => gate!.beforeToolCall!({ toolCallId: "c", toolName: "shop_order", args: {} }, {} as never);
  expect(await call()).toMatchObject({ type: "block" });
  tools.see(messages);
  expect(await call()).toBeUndefined();
  expect(shortenToolResults(messages, 1)).toBe(messages);
  tools.see([{ role: "user", content: "summary" }]);
  expect(await call()).toMatchObject({ type: "block" });
});

it("drops the prose of a schema, never a parameter that happens to be called description", () => {
  expect(
    parametersOnly({
      $schema: "x",
      type: "object",
      description: "prose",
      properties: { description: { type: "string", description: "prose" }, list: { type: "array", items: { type: "string", title: "prose" } } },
      required: ["description"],
    }),
  ).toEqual({ type: "object", properties: { description: { type: "string" }, list: { type: "array", items: { type: "string" } } }, required: ["description"] });
});
