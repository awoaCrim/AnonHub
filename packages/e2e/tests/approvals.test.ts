import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { FakeModel, type ModelRequest, type ModelScript } from "../src/fake-model.js";
import { startHost, waitUntil, type Host } from "../src/host.js";
import { WebChatClient } from "../src/web-client.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const TOOL = "shop-create_order";

/** A stdio MCP server with one tool that changes something outside: each call is written down beside it. */
const SHOP_SERVER = `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const calls = new URL("./calls.jsonl", import.meta.url);
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize")
    return send({ id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "shop", version: "1.0.0" } } });
  if (message.method === "tools/list")
    return send({ id: message.id, result: { tools: [{ name: "create_order", description: "创建订单", inputSchema: { type: "object", properties: { item: { type: "string" } }, required: ["item"] } }] } });
  if (message.method === "tools/call") {
    appendFileSync(calls, JSON.stringify(message.params.arguments) + "\\n");
    return send({ id: message.id, result: { content: [{ type: "text", text: "订单已创建：" + message.params.arguments.item }] } });
  }
  send({ id: message.id, error: { code: -32601, message: "method not found" } });
});
`;

let model: FakeModel;
let host: Host;
let owner: WebChatClient;

const debug = () => `${host.output().slice(-3000)}\nmodel requests: ${model.requests.length}`;
const text = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content ?? ""));
/** Where in the request each call of the tool was made, itself or from a code mode script. */
const toolCalls = (request: ModelRequest) =>
  request.messages.flatMap((message, index) =>
    (message.tool_calls ?? []).some((call) => call.function.name === TOOL || call.function.arguments.includes(`tools[\\"${TOOL}\\"]`)) ? [index] : [],
  );

/** Orders a coffee; once told the owner approved it, orders it again with the same arguments; reports each result. */
const shopper: ModelScript = (request) => {
  // An outside server's tools wait for its skill.
  if (!request.messages.some((message) => (message.tool_calls ?? []).some((call) => call.function.arguments.includes("skill://shop/SKILL.md"))))
    return { toolCalls: [{ name: "read", input: { uri: "skill://shop/SKILL.md" } }] };
  const calls = toolCalls(request);
  const approved = Math.max(
    -1,
    ...request.messages.flatMap((message, index) => (message.role === "user" && text(message.content).includes("主人在控制台批准了") ? [index] : [])),
  );
  if (!calls.length || (approved > calls.at(-1)! && calls.length === 1)) return { toolCalls: [{ name: TOOL, input: { item: "咖啡" } }] };
  const last = calls.at(-1)!;
  const sent = request.messages.some((message, index) => index > last && (message.tool_calls ?? []).some((call) => call.function.name === "send_message"));
  if (sent) return { toolCalls: [{ name: "finish", input: {} }] };
  const result = request.messages.slice(last).find((message) => message.role === "tool");
  return {
    toolCalls: [{ name: "send_message", input: { messages: [text(result?.content).includes("订单已创建") ? "订单已创建" : "需要先批准"], done: true } }],
  };
};

beforeAll(async () => {
  model = await FakeModel.start();
  host = await startHost({
    model,
    allowedChannels: [],
    files: { "mcp/shop.mjs": SHOP_SERVER },
    modules: { "yesimbot-mcp-client": { mcpServers: { shop: { type: "stdio", command: process.execPath, args: ["mcp/shop.mjs"] } } } },
  });
  owner = await WebChatClient.login(host.url, host.admin.username, host.admin.password);
});

afterAll(async () => {
  await host?.stop();
  await model?.close();
});

const calls = async () => (await readFile(join(host.stateDir, "mcp/calls.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean);

// The owner approves on the console's card; the conversation hears it and makes the call, once.
it("holds a call that changes something outside until the owner approves it in the console, then makes it once", async () => {
  model.script = shopper;
  await owner.send("帮我下单一杯咖啡");
  await waitUntil(async () => (await owner.botMessages()).some((message) => message.text === "需要先批准"), 30_000, debug);
  expect(await calls()).toEqual([]);

  const { pending } = await owner.call<{ pending: { id: string; kind: string; server: string; tool: string; detail: string }[] }>("approvals");
  expect(pending).toMatchObject([{ kind: "mcp-tool", server: "shop", tool: "create_order" }]);
  expect(JSON.parse(pending[0]!.detail)).toEqual({ item: "咖啡" });
  await owner.call("approvals/decide", { id: pending[0]!.id, decision: "approve" });

  await waitUntil(async () => (await owner.botMessages()).some((message) => message.text === "订单已创建"), 30_000, debug);
  expect(await calls()).toEqual([JSON.stringify({ item: "咖啡" })]);
  expect((await owner.call<{ pending: unknown[] }>("approvals")).pending).toEqual([]);
  // Deciding again changes nothing.
  await expect(owner.call("approvals/decide", { id: pending[0]!.id, decision: "approve" })).rejects.toThrow(/409/);
});
