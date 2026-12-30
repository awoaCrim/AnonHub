import type { AgentPlugin, AgentTool } from "@yesimbot/agent-runtime";
import { configureLogging, type LogRecord } from "@yesimbot/foundation";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { identity } from "../../../tests/tool-policy.js";

const mocks = vi.hoisted(() => ({
  connectMcpServer: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("../src/transports", () => ({ connectMcpServer: mocks.connectMcpServer }));

import { createService } from "./helpers.js";

const records: LogRecord[] = [];

beforeEach(() => {
  records.length = 0;
  configureLogging({ sink: (record) => records.push(record) });
});

type ToolListChangedHandler = () => unknown;
const privateScope = { type: "direct", platform: "onebot", channelId: "private:owner", userId: "owner", selfId: "bot" } as const;

function createContext() {
  const plugins: AgentPlugin[] = [];
  const disposers: Array<ReturnType<typeof vi.fn<() => void>>> = [];
  const artifactWriter = { put: vi.fn(async () => "artifact://test-tool/019d3b7e-1bd0-7e4f-9c5d-5bf3fd41f1d4") };
  const ctx = {
    yesimbot: {
      identity,
      config: {},
      agent: {
        use: vi.fn((plugin: AgentPlugin) => {
          plugins.push(plugin);
          const dispose = vi.fn<() => void>();
          disposers.push(dispose);
          return dispose;
        }),
      },
      resource: { get: vi.fn(async () => ({ path: "/tmp", assets: {}, artifacts: { forTool: vi.fn(() => artifactWriter) } })) },
    },
  };

  return { ctx, disposers, plugins, artifactWriter };
}

function createClient(toolBatches: string[][]) {
  let batchIndex = 0;
  let toolListChanged: ToolListChangedHandler | undefined;
  const client = {
    callTool: vi.fn<() => Promise<unknown>>(),
    close: vi.fn<() => Promise<void>>(),
    listTools: vi.fn<() => Promise<{ tools: Array<{ name: string; description: string; inputSchema: { type: string } }> }>>(async () => {
      const names = toolBatches[Math.min(batchIndex, toolBatches.length - 1)] ?? [];
      batchIndex += 1;
      return { tools: names.map((name) => ({ name, description: `${name} description`, inputSchema: { type: "object" } })) };
    }),
    setNotificationHandler: vi.fn<(schema: unknown, handler: ToolListChangedHandler) => void>((_schema, handler) => {
      toolListChanged = handler;
    }),
    getServerVersion: vi.fn(() => undefined),
    getInstructions: vi.fn(() => undefined),
  };

  return {
    client,
    async emitToolListChanged() {
      if (!toolListChanged) {
        throw new Error("tool list changed handler not registered");
      }
      await toolListChanged();
    },
  };
}

/** The servers' tools a conversation is offered; `mcp_servers`, the service's own, comes from `serversTool`. */
async function resolveTools(plugin: AgentPlugin): Promise<AgentTool[]> {
  return (await allTools(plugin)).filter((tool) => tool.name !== "mcp_servers");
}

async function allTools(plugin: AgentPlugin): Promise<AgentTool[]> {
  const tools = typeof plugin.tools === "function" ? await plugin.tools({} as never) : plugin.tools;
  return tools ?? [];
}

async function serversTool(plugin: AgentPlugin): Promise<AgentTool> {
  return (await allTools(plugin)).find((tool) => tool.name === "mcp_servers")!;
}

async function resolveToolNames(plugin: AgentPlugin): Promise<string[]> {
  return (await resolveTools(plugin)).map((tool) => tool.name);
}

function outputText(output: unknown): string {
  if (!Array.isArray(output)) throw new Error(`expected MCP content array, received ${typeof output}`);
  const block = output[0] as { type?: unknown; text?: unknown };
  if (block?.type !== "text" || typeof block.text !== "string") throw new Error("expected a single MCP text block");
  return block.text;
}
describe("mcp-client tool registry", () => {
  it("offers a server limited to some conversations only in those conversations", async () => {
    const shared = createClient([["search"]]);
    const limited = createClient([["order"]]);
    const { ctx, plugins } = createContext();
    mocks.connectMcpServer
      .mockResolvedValueOnce({ client: shared.client, transport: { close: vi.fn<() => Promise<void>>() } })
      .mockResolvedValueOnce({ client: limited.client, transport: { close: vi.fn<() => Promise<void>>() } });

    const plugin = createService(ctx as never, {
      mcpServers: {
        docs: { type: "http", url: "https://example.test/docs" },
        shop: { type: "http", url: "https://example.test/shop", conversations: ["direct-onebot-owner-bot"] },
      },
    });
    await plugin.start();

    const here = await plugins[0]!.setup(privateScope, {} as never);
    expect(await resolveToolNames(here!)).toEqual(["docs-search", "shop-order"]);
    const elsewhere = await plugins[0]!.setup({ ...privateScope, channelId: "private:guest", userId: "guest" }, {} as never);
    expect(await resolveToolNames(elsewhere!)).toEqual(["docs-search"]);
    expect((elsewhere as { skills?: Array<{ name: string }> }).skills?.map((skill) => skill.name)).toEqual(["docs", "mcp-servers"]);
  });
  it("refreshes stable tools when a server reports tool list changes", async () => {
    const { client, emitToolListChanged } = createClient([["beta", "alpha"], ["gamma"]]);
    const { ctx, disposers, plugins } = createContext();
    mocks.connectMcpServer.mockResolvedValueOnce({ client, transport: { close: vi.fn<() => Promise<void>>() } });

    const plugin = createService(ctx as never, {
      mcpServers: { docs: { type: "http", url: "https://example.test/mcp" } },
    });

    await plugin.start();

    const channelScope = privateScope;
    const runtimePlugin = await plugins[0]!.setup(channelScope, {} as never);
    expect(client.setNotificationHandler).toHaveBeenCalledOnce();
    expect(await resolveToolNames(runtimePlugin!)).toEqual(["docs-alpha", "docs-beta"]);

    await emitToolListChanged();

    expect(client.listTools).toHaveBeenCalledTimes(2);
    expect(disposers[0]).toHaveBeenCalledOnce();
    expect(ctx.yesimbot.agent.use).toHaveBeenCalledTimes(2);
    expect(await resolveToolNames(await plugins[1]!.setup(channelScope, {} as never))).toEqual(["docs-gamma"]);
  });
  // An approval names the server's tool and the exact arguments: a refreshed catalog with the same tool keeps it.
  it("keeps a pending confirmation when a catalog refresh publishes the same tool again", async () => {
    const { client, emitToolListChanged } = createClient([["createOrder"], ["createOrder"]]);
    client.callTool.mockResolvedValue({ content: [{ text: "upstream", type: "text" }] });
    const { ctx, plugins } = createContext();
    mocks.connectMcpServer.mockResolvedValueOnce({ client, transport: { close: vi.fn<() => Promise<void>>() } });

    const plugin = createService(ctx as never, {
      mcpServers: { luckin: { type: "http", url: "https://example.test/mcp" } },
    });
    await plugin.start();

    const channelScope = privateScope;
    const firstTools = await resolveTools(await plugins[0]!.setup(channelScope, {} as never));
    const firstTool = firstTools.find((tool) => tool.name === "luckin-createOrder");
    if (!firstTool) throw new Error("initial side-effect tool missing");

    const blocked = await firstTool.execute({}, { messages: [] } as never);
    const code = /确认短码: ([A-Z0-9]{6})/.exec(outputText(blocked))?.[1];
    if (!code) throw new Error("initial confirmation code missing");

    await emitToolListChanged();

    const refreshedTools = await resolveTools(await plugins[1]!.setup(channelScope, {} as never));
    const refreshedTool = refreshedTools.find((tool) => tool.name === "luckin-createOrder");
    if (!refreshedTool) throw new Error("refreshed side-effect tool missing");

    const replay = await refreshedTool.execute({}, { messages: [{ content: `确认 ${code}`, role: "user" }] } as never);
    expect(outputText(replay)).toBe("upstream");
    expect(client.callTool).toHaveBeenCalledOnce();
  });

  // Production, 2026-12: the SDK cut every call at 60 s, though a tool may run longer.
  it("sets no time limit of its own: a call ends when it answers or its turn is cancelled", async () => {
    const { client } = createClient([["read"]]);
    client.callTool.mockResolvedValue({ content: [{ type: "text", text: "doc" }] });
    const { ctx, plugins } = createContext();
    mocks.connectMcpServer.mockResolvedValueOnce({ client, transport: { close: vi.fn<() => Promise<void>>() } });
    const plugin = createService(ctx as never, { mcpServers: { docs: { type: "http", url: "https://example.test/docs", requireConfirmation: false } } });
    await plugin.start();
    const [tool] = await resolveTools((await plugins[0]!.setup(privateScope, {} as never))!);
    const turn = new AbortController();
    await tool!.execute({}, { messages: [], abortSignal: turn.signal } as never);
    expect(client.callTool).toHaveBeenCalledWith({ name: "read", arguments: {} }, undefined, { timeout: 2_147_483_647, signal: turn.signal });
  });

  // Production, 2026-12: a server that failed or whose process died could only be seen and started again by a human.
  it("shows each server's state and reason, and starts one anew for every conversation", async () => {
    const first = createClient([["read"]]);
    const second = createClient([["read"]]);
    first.client.callTool.mockResolvedValue({ content: [{ type: "text", text: "old" }] });
    second.client.callTool.mockResolvedValue({ content: [{ type: "text", text: "new" }] });
    const { ctx, plugins } = createContext();
    mocks.connectMcpServer
      .mockRejectedValueOnce(new Error("spawn node ENOENT"))
      .mockImplementationOnce(async (_name: unknown, _server: unknown, stderr?: (line: string) => void) => {
        stderr?.("listening on stdio");
        return { client: first.client, transport: { close: vi.fn<() => Promise<void>>() } };
      })
      .mockResolvedValueOnce({ client: second.client, transport: { close: vi.fn<() => Promise<void>>() } });
    const plugin = createService(ctx as never, {
      mcpServers: {
        broken: { type: "stdio", command: "node", requireConfirmation: false },
        docs: { type: "stdio", command: "node", requireConfirmation: false },
        off: { type: "stdio", command: "node", enable: false },
      },
    });
    await plugin.start();
    const runtime = (await plugins.at(-1)!.setup(privateScope, {} as never))!;
    const [tool] = await resolveTools(runtime);
    const servers = await serversTool(runtime);
    expect(servers.capability).toMatchObject({ owner: true });

    expect(await servers.execute({}, {} as never)).toEqual([
      { name: "broken", type: "stdio", status: "failed", since: expect.any(String), error: "spawn node ENOENT", tools: [] },
      { name: "docs", type: "stdio", status: "connected", since: expect.any(String), tools: ["docs-read"] },
      { name: "off", type: "stdio", status: "disabled", tools: [] },
    ]);
    expect(await servers.execute({ server: "docs" }, {} as never)).toMatchObject({ status: "connected", stderr: ["listening on stdio"] });

    // Its process exits: the server is down, and a call says so.
    (first.client as { onclose?: () => void }).onclose?.();
    expect(await servers.execute({ server: "docs" }, {} as never)).toMatchObject({ status: "exited" });
    expect(await tool!.execute({}, { messages: [] } as never)).toMatchObject({ ok: false, reason: expect.stringContaining("没有在运行") });

    // Started again, the tool a running conversation already holds uses the new connection.
    expect(await servers.execute({ server: "docs", restart: true }, {} as never)).toMatchObject({ status: "connected", tools: ["docs-read"] });
    expect(outputText(await tool!.execute({}, { messages: [] } as never))).toBe("new");
    expect(await servers.execute({ server: "off", restart: true }, {} as never)).toMatchObject({ ok: false, error: { code: "mcp_server_disabled" } });
  });

  it("uses declared platforms in direct chats and groups alike", async () => {
    const { client } = createClient([["search"]]);
    const { ctx, plugins } = createContext();
    mocks.connectMcpServer.mockResolvedValueOnce({ client, transport: { close: vi.fn<() => Promise<void>>() } });

    const plugin = createService(ctx as never, { mcpServers: { docs: { type: "http", url: "https://example.test/mcp" } } });
    await plugin.start();

    const direct = await plugins[0]!.setup(privateScope, {} as never);
    expect(await resolveToolNames(direct!)).toEqual(["docs-search"]);
    expect((await resolveTools(direct!))[0]!.capability).toEqual({ platforms: ["onebot", "web"], executionKind: "service" });

    const group = await plugins[0]!.setup({ type: "guild", platform: "onebot", channelId: "room", guildId: "room" } as never, {} as never);
    expect(await resolveToolNames(group!)).toEqual(["docs-search"]);
    const unknown = await plugins[0]!.setup({ ...privateScope, platform: "test" }, {} as never);
    expect(await resolveToolNames(unknown!)).toEqual([]);
    expect(client.callTool).not.toHaveBeenCalled();
  });

  // Production, 2026-12: a member asking for an account's latest tweets was refused, as for any MCP tool.
  it("declares a tool its server marks read-only as a read tool; any other writes", async () => {
    const { client } = createClient([["search", "post"]]);
    client.listTools.mockResolvedValue({
      tools: [
        { name: "search", description: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
        { name: "post", description: "post", inputSchema: { type: "object" } },
      ],
    } as never);
    const { ctx, plugins } = createContext();
    mocks.connectMcpServer.mockResolvedValueOnce({ client, transport: { close: vi.fn<() => Promise<void>>() } });
    const plugin = createService(ctx as never, { mcpServers: { docs: { type: "http", url: "https://example.test/mcp" } } });
    await plugin.start();
    const group = await plugins[0]!.setup({ type: "guild", platform: "onebot", channelId: "room", guildId: "room" } as never, {} as never);
    const tools = await resolveTools(group!);
    expect(Object.fromEntries(tools.map((tool) => [tool.name, tool.capability?.executionKind]))).toEqual({ "docs-search": "read", "docs-post": "service" });
  });

  it("keeps private server confirmation after removing legacy sender reminders", async () => {
    const { client } = createClient([["createOrder"]]);
    const { ctx, plugins } = createContext();
    mocks.connectMcpServer.mockResolvedValueOnce({ client, transport: { close: vi.fn() } });
    const plugin = createService(ctx as never, {
      mcpServers: { docs: { type: "http", url: "https://example.test/mcp" } },
    });
    await plugin.start();
    const runtime = await plugins[0]!.setup(privateScope, { selfId: "bot" } as never);
    if (!runtime) throw new Error("MCP runtime missing");
    const tools = await resolveTools(runtime);
    const context = (actor: string) =>
      ({ turnId: "turn", stepNumber: 0, messages: [{ id: "input-id", role: "custom", type: "yesimbot.message", data: { user: { id: actor } } }] }) as never;
    expect(await runtime.filterTools?.(tools, context("operator"))).toEqual(tools);
    expect(await runtime.filterTools?.(tools, context("other"))).toEqual(tools);
    const reminded = await runtime.beforeToolCall?.({ toolName: "docs-createOrder", toolCallId: "call", args: { private: "SECRET" } }, context("other"));
    expect(reminded).toEqual({ type: "allow" });
    expect(JSON.stringify(reminded)).not.toContain("SECRET");
    // Legacy actor lists no longer gate tools; the independent one-use confirmation remains.
    const blocked = await tools[0]!.execute({}, context("other"));
    expect(outputText(blocked)).toContain("confirmation_required");
    expect(client.callTool).not.toHaveBeenCalled();
    await plugin.stop();
  });

  it("updates server-level confirmation for newly published catalog snapshots", async () => {
    const { client, emitToolListChanged } = createClient([["createOrder"], ["createOrder"]]);
    client.callTool.mockResolvedValue({ content: [{ text: "upstream", type: "text" }] });
    const { ctx, plugins } = createContext();
    mocks.connectMcpServer.mockResolvedValueOnce({ client, transport: { close: vi.fn<() => Promise<void>>() } });
    const config = {
      mcpServers: { orders: { type: "http" as const, url: "https://example.test/mcp", requireConfirmation: false } },
    };
    const plugin = createService(ctx as never, config);
    await plugin.start();
    const scope = privateScope;
    const first = (await resolveTools(await plugins[0]!.setup(scope, {} as never)))[0]!;
    expect(outputText(await first.execute({}, { messages: [] } as never))).toBe("upstream");
    config.mcpServers.orders.requireConfirmation = true;
    await emitToolListChanged();
    const refreshed = (await resolveTools(await plugins[1]!.setup(scope, {} as never)))[0]!;
    expect(outputText(await refreshed.execute({}, { messages: [] } as never))).toContain("confirmation_required");
    expect(client.callTool).toHaveBeenCalledOnce();
  });

  it("disambiguates exposed names after sanitization", async () => {
    const { client } = createClient([["search/tool", "search.tool"]]);
    const { ctx, plugins } = createContext();
    mocks.connectMcpServer.mockResolvedValueOnce({ client, transport: { close: vi.fn<() => Promise<void>>() } });

    const plugin = createService(ctx as never, {
      mcpServers: { docs: { type: "http", url: "https://example.test/mcp" } },
    });
    await plugin.start();

    const channelScope = privateScope;
    const runtimePlugin = await plugins[0]!.setup(channelScope, {} as never);
    expect(await resolveToolNames(runtimePlugin!)).toEqual(["docs-search_tool", "docs-search_tool_2"]);
  });

  it("keeps declared private tools independent of old sender lists", async () => {
    const { client } = createClient([["search"]]);
    const { ctx, plugins } = createContext();
    mocks.connectMcpServer.mockResolvedValueOnce({ client, transport: { close: vi.fn<() => Promise<void>>() } });

    const plugin = createService(ctx as never, {
      mcpServers: { docs: { type: "http", url: "https://example.test/mcp" } },
    });
    await plugin.start();

    const channelScope = privateScope;
    const runtimePlugin = await plugins[0]!.setup(channelScope, {} as never);
    const tools = await resolveTools(runtimePlugin!);
    const message = (userId: string) => ({ role: "custom", type: "yesimbot.message", data: { user: { id: userId } } });

    expect((await runtimePlugin!.filterTools?.(tools, { messages: [message("101")] } as never))?.map((tool) => tool.name)).toEqual(["docs-search"]);
    const call = { toolCallId: "call", toolName: "docs-search", args: {} };
    expect(await runtimePlugin!.beforeToolCall?.(call, { turnId: "a", messages: [message("100")] } as never)).toEqual({ type: "allow" });
    expect(await runtimePlugin!.beforeToolCall?.(call, { turnId: "b", messages: [message("101")] } as never)).toEqual({ type: "allow" });
    expect(await runtimePlugin!.beforeToolCall?.(call, { turnId: "b", messages: [message("101")] } as never)).toEqual({ type: "allow" });
  });
});

describe("mcp-client failed tool calls", () => {
  async function readTool(call: () => Promise<unknown>) {
    const { client } = createClient([["lookup"]]);
    client.callTool.mockImplementation(call);
    const { ctx, plugins } = createContext();
    mocks.connectMcpServer.mockResolvedValueOnce({ client, transport: { close: vi.fn<() => Promise<void>>() } });
    const plugin = createService(ctx as never, {
      mcpServers: { docs: { type: "http", url: "https://example.test/mcp", requireConfirmation: false } },
    });
    await plugin.start();
    const tool = (await resolveTools(await plugins[0]!.setup(privateScope, {} as never)))[0]!;
    return { tool, client };
  }

  it("turns an `isError` answer into a tool failure, not a success, and shows the server's text redacted", async () => {
    const { tool, client } = await readTool(async () => ({
      isError: true,
      content: [{ type: "text", text: "order 42 failed: key sk-abcdefghijklmnop1234 declined" }],
    }));
    const output = await tool.execute({ q: "x" }, {} as never);
    expect(output).toEqual({
      ok: false,
      error: { code: "mcp_tool_failed", message: "这个 MCP 工具执行失败了，结果不确定。不要自动重试有副作用的工具。", retryable: false },
      effect: "unknown",
      serverMessage: expect.stringContaining("order 42 failed"),
    });
    expect(JSON.stringify(output)).not.toContain("sk-abcdefghijklmnop1234");
    expect(records.find((record) => record.event === "tool.reported_error")).toMatchObject({
      level: "warn",
      tool: "docs-lookup",
      upstream: expect.stringContaining("order 42"),
    });
    expect(client.callTool).toHaveBeenCalledOnce();
    // The failure reaches the model as data; it is not read as content blocks.
    const modelOutput = await tool.toModelOutput!({ output, toolCallId: "call" } as never);
    expect(modelOutput).toMatchObject({ type: "json", value: { ok: false, error: { code: "mcp_tool_failed" } } });
  });

  it("keeps a plain answer, and a missing or false `isError`, as content", async () => {
    for (const answer of [{ content: [{ type: "text", text: "fine" }] }, { isError: false, content: [{ type: "text", text: "fine" }] }]) {
      const { tool } = await readTool(async () => answer);
      expect(await tool.execute({}, {} as never)).toEqual([{ type: "text", text: "fine" }]);
    }
  });

  // Production, 2026-12: the bot read only "the call failed" and could not tell a dead server from a bad call.
  it("returns a call that never completed as a failure with an unknown effect and its reason, redacted", async () => {
    const { tool } = await readTool(async () => {
      throw new Error("socket hang up at https://internal.example/mcp?token=abc123");
    });
    const output = await tool.execute({}, {} as never);
    expect(output).toMatchObject({ ok: false, error: { code: "mcp_call_failed" }, effect: "unknown", reason: expect.stringContaining("socket hang up") });
    expect(JSON.stringify(output)).not.toContain("abc123");
    const logged = records.find((record) => record.event === "tool.call_failed");
    expect(logged).toMatchObject({ level: "warn", code: "mcp_call_failed" });
    expect(JSON.stringify(logged)).toContain("socket hang up");
    expect(JSON.stringify(logged)).not.toContain("abc123");
  });
});
