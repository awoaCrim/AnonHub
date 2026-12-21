import type { AgentPlugin, AgentTool } from "@yesimbot/agent-runtime";
import { describe, expect, it, vi } from "vitest";

import { identity } from "../../../tests/tool-policy.js";

const mocks = vi.hoisted(() => ({
  connectMcpServer: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("../src/transports", () => ({ connectMcpServer: mocks.connectMcpServer }));

import { createService } from "./helpers.js";

const scope = { type: "direct", platform: "onebot", channelId: "private:owner", userId: "owner", selfId: "bot" } as const;

type Listed = { name: string; description: string; inputSchema: { type: string }; annotations?: { readOnlyHint?: boolean } };

async function start(tools: Listed[], server: Record<string, unknown>, runtime?: { agent?: { name: string; tools: string[] } }) {
  const client = {
    callTool: vi.fn<() => Promise<unknown>>().mockRejectedValue(new Error("down")),
    close: vi.fn<() => Promise<void>>(),
    listTools: vi.fn(async () => ({ tools })),
    setNotificationHandler: vi.fn(),
    getServerVersion: vi.fn(() => undefined),
    getInstructions: vi.fn(() => undefined),
  };
  const plugins: AgentPlugin[] = [];
  const ctx = {
    yesimbot: {
      identity,
      config: {},
      agent: {
        use: vi.fn((plugin: AgentPlugin) => {
          plugins.push(plugin);
          return vi.fn<() => void>();
        }),
      },
      resource: { get: vi.fn(async () => ({ path: "/tmp", assets: {}, artifacts: { forTool: vi.fn(() => ({ put: vi.fn() })) } })) },
    },
  };
  mocks.connectMcpServer.mockResolvedValueOnce({ client, transport: { close: vi.fn<() => Promise<void>>() } });
  const service = createService(ctx as never, { mcpServers: { docs: { type: "http", url: "https://example.test/mcp", ...server } } } as never);
  await service.start();
  const plugin = await plugins[0]!.setup(scope, {} as never, runtime as never);
  // The servers' tools; mcp_servers, the service's own, is tested on its own.
  const offered = ((typeof plugin.tools === "function" ? await plugin.tools({} as never) : plugin.tools) ?? []).filter((tool) => tool.name !== "mcp_servers");
  return offered as AgentTool[];
}

const listed = (...names: string[]): Listed[] => names.map((name) => ({ name, description: name, inputSchema: { type: "object" } }));

describe("mcp-client tool selection", () => {
  it("offers only the listed tools, minus the excluded ones", async () => {
    const tools = await start(listed("a", "b", "c", "d"), { tools: ["a", "b", "c"], excludeTools: ["b"] });
    expect(tools.map((tool) => tool.name)).toEqual(["docs-a", "docs-c"]);
  });

  it("drops only the excluded tool when no list is given", async () => {
    const tools = await start(listed("a", "b"), { excludeTools: ["b"] });
    expect(tools.map((tool) => tool.name)).toEqual(["docs-a"]);
  });

  // User, 2026-12-20: tools follow the bot, not the conversation its work was handed over in.
  it("offers a server limited to other conversations to the background work of a bot given its tools", async () => {
    const server = { conversations: ["guild-onebot-elsewhere"] };
    const offered = async (tools: string[]) => (await start(listed("a", "b"), server, { agent: { name: "bot", tools } })).map((tool) => tool.name);
    expect(await offered(["docs-*"])).toEqual(["docs-a", "docs-b"]);
    expect(await offered(["docs-b"])).toEqual(["docs-a", "docs-b"]);
    // A bot given every tool has this server's too.
    expect(await offered([])).toEqual(["docs-a", "docs-b"]);
    expect(await offered(["web_search"])).toEqual([]);
    expect(await start(listed("a"), server)).toEqual([]);
  });

  it("offers every tool when neither is set", async () => {
    const tools = await start(listed("a", "b"), {});
    expect(tools.map((tool) => tool.name)).toEqual(["docs-a", "docs-b"]);
  });
});

describe("mcp-client retry guidance", () => {
  it("says a read-only tool can be retried and keeps the caution for the others", async () => {
    const tools = await start(
      [
        { name: "lookup", description: "d", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
        { name: "write", description: "d", inputSchema: { type: "object" } },
      ],
      { requireConfirmation: false },
    );
    const failure = async (name: string) => JSON.stringify(await tools.find((tool) => tool.name === name)!.execute({}, { messages: [] } as never));
    expect(await failure("docs-lookup")).toContain("可以重试");
    expect(await failure("docs-write")).toContain("不要自动重试有副作用的工具");
  });
});
