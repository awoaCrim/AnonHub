import { EphemeralImageProjectionStore, type AgentPlugin, type AgentTool } from "@yesimbot/agent-runtime";
import { configureLogging } from "@yesimbot/foundation";
import type { SkillfulPlugin } from "koishi-plugin-yesimbot";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { identity } from "../../../tests/tool-policy.js";

const mocks = vi.hoisted(() => ({
  connectMcpServer: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("../src/transports", () => ({ connectMcpServer: mocks.connectMcpServer }));

import { createService } from "./helpers.js";

beforeEach(() => {
  configureLogging({ sink: () => undefined });
});

const PNG_BASE64 = "iVBORw0KGgo="; // decodes to a tiny PNG header

function createContext() {
  const plugins: AgentPlugin[] = [];
  const disposers: Array<() => void> = [];
  const artifactPut = vi.fn(async (bytes: Uint8Array, metadata: { mediaType?: string; filename?: string }) => {
    void bytes;
    void metadata;
    return "artifact://tools-listSnapshots/019d3b7e-1bd0-7e4f-9c5d-5bf3fd41f1d4";
  });
  const artifactForTool = vi.fn(() => ({ put: artifactPut }));
  const ctx = {
    yesimbot: {
      identity,
      config: {},
      agent: {
        use: vi.fn((plugin: AgentPlugin) => {
          plugins.push(plugin);
          const dispose = vi.fn();
          disposers.push(dispose);
          return dispose;
        }),
      },
      resource: { get: vi.fn(async () => ({ path: "/tmp", assets: {}, artifacts: { forTool: artifactForTool } })) },
    },
  };
  return { ctx, disposers, plugins, artifactForTool, artifactPut };
}

function createClient(toolNames: string[] = ["listSnapshots"], server: { version?: object; instructions?: string } = {}) {
  return {
    callTool: vi.fn(),
    close: vi.fn(async () => undefined),
    listTools: vi.fn(async () => ({ tools: toolNames.map((name) => ({ name, description: "take a screenshot", inputSchema: { type: "object" } })) })),
    setNotificationHandler: vi.fn(),
    getServerVersion: vi.fn(() => server.version),
    getInstructions: vi.fn(() => server.instructions),
  };
}

async function buildPlugin(
  serverName = "tools",
  toolNames: string[] = ["listSnapshots"],
  server: { version?: object; instructions?: string } = {},
  runtime?: object,
) {
  const { ctx, plugins, artifactForTool, artifactPut } = createContext();
  const client = createClient(toolNames, server);
  mocks.connectMcpServer.mockResolvedValueOnce({ client, transport: { close: vi.fn(async () => undefined) } });
  const plugin = createService(ctx as never, {
    mcpServers: { [serverName]: { type: "http", url: "https://example.test/mcp" } },
  });
  await plugin.start();
  const agentPlugin = await plugins[0]!.setup(
    { type: "direct", platform: "onebot", channelId: "private:owner", userId: "owner", selfId: "bot" } as never,
    {} as never,
    runtime as never,
  );
  if (!agentPlugin) throw new Error("MCP runtime plugin was not created");
  return { client, agentPlugin: agentPlugin as SkillfulPlugin, artifactForTool, artifactPut };
}

describe("mcp-client media outputs", () => {
  it("hands a JSON text block on without its indentation and empty fields, and other text as it is", async () => {
    const { client, agentPlugin } = await buildPlugin();
    const json = JSON.stringify(
      { mode: "search", preset: null, category: "", filters: [], meta: {}, hits: [{ name: "a", tags: [] }, null], ok: false, count: 0 },
      null,
      2,
    );
    client.callTool.mockResolvedValueOnce({
      content: [
        { type: "text", text: json },
        { type: "text", text: "{ 不是 JSON" },
      ],
    });
    const tool = agentPlugin.tools![0]!;
    const output = await tool.execute({}, {} as never);
    if (typeof tool.toModelOutput !== "function") throw new Error("toModelOutput unavailable");
    expect(await tool.toModelOutput({ output, toolCallId: "call-1" })).toEqual({
      type: "text",
      value: '{"mode":"search","hits":[{"name":"a"},null],"ok":false,"count":0}\n{ 不是 JSON',
    });
  });

  it("persists supported inline images as artifact references", async () => {
    const { client, agentPlugin, artifactForTool, artifactPut } = await buildPlugin();
    client.callTool.mockResolvedValueOnce({ content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }] });

    const tool = agentPlugin.tools![0]!;
    const output = await tool.execute({}, {} as never);

    if (typeof tool.toModelOutput !== "function") throw new Error("toModelOutput unavailable");
    const modelOutput = await tool.toModelOutput({ output, toolCallId: "call-1" });

    expect(modelOutput).toMatchObject({ type: "text" });
    const value = (modelOutput as { value: string }).value;
    expect(value).toContain("artifact://tools-listSnapshots/019d3b7e-1bd0-7e4f-9c5d-5bf3fd41f1d4");
    expect(value).not.toContain("iVBORw0KGgo");
    expect(value).not.toContain("base64");
    expect(artifactForTool).toHaveBeenCalledWith("tools-listSnapshots");
    const [bytes, metadata] = artifactPut.mock.calls[0]!;
    expect([...bytes]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(metadata).toEqual({ mediaType: "image/png", filename: "mcp-image" });
  });
  it("shows a model that takes images the returned pictures in the turn, and keeps only their URIs after it", async () => {
    const projection = new EphemeralImageProjectionStore();
    const runtime = {
      imageProjection: projection,
      imagePreview: { mode: "native", preview: (request: never) => (projection.stageFrames(request), { mode: "native" }) },
    };
    const { client, agentPlugin } = await buildPlugin("tools", ["listSnapshots"], {}, runtime);
    client.callTool.mockResolvedValueOnce({ content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }] });
    const tool = agentPlugin.tools![0]!;
    const output = await tool.execute({}, { toolCallId: "call-1", turnId: "turn-1" } as never);
    expect(await tool.toModelOutput!({ output, toolCallId: "call-1" } as never)).toEqual({
      type: "content",
      value: [
        { type: "text", text: expect.stringContaining("artifact://") },
        { type: "image-data", data: PNG_BASE64, mediaType: "image/png" },
      ],
    });
    projection.clearTurn("turn-1");
    expect(await tool.toModelOutput!({ output, toolCallId: "call-1" } as never)).toMatchObject({ type: "text" });
  });

  it("sanitizes unsafe server and tool names before artifact persistence", async () => {
    const { client, agentPlugin, artifactForTool } = await buildPlugin("mcp hub", ["search/tool"]);
    client.callTool.mockResolvedValueOnce({ content: [{ type: "image", data: PNG_BASE64, mimeType: "image/png" }] });

    const tool = agentPlugin.tools![0]!;
    expect(tool.name).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(tool.name).toBe("mcp_hub-search_tool");

    const output = await tool.execute({}, {} as never);
    if (typeof tool.toModelOutput !== "function") throw new Error("toModelOutput unavailable");
    await tool.toModelOutput({ output, toolCallId: "call-1" });

    expect(artifactForTool).toHaveBeenCalledWith("mcp_hub-search_tool");
    expect(client.callTool).toHaveBeenCalledWith({ name: "search/tool", arguments: {} }, undefined, { timeout: 2_147_483_647 });
  });
  // Production, 2026-12: a document's pictures were dropped past ten; each is a file the model reads when it wants it.
  it("keeps every inline image of a result", async () => {
    const { client, agentPlugin, artifactPut } = await buildPlugin();
    const image = { type: "image", data: PNG_BASE64, mimeType: "image/png" };
    client.callTool.mockResolvedValueOnce({ content: Array.from({ length: 12 }, () => image) });

    const tool = agentPlugin.tools![0]!;
    const output = await tool.execute({}, {} as never);
    if (typeof tool.toModelOutput !== "function") throw new Error("toModelOutput unavailable");
    await tool.toModelOutput({ output, toolCallId: "call-1" });

    expect(artifactPut).toHaveBeenCalledTimes(12);
  });

  // Production, 2026-12: PoB codes and character pages were cut at 30 000 characters without a word; Core's output
  // budget marks a long result as a preview and keeps all of it for read_tool_output.
  it("hands a long text result to Core whole", async () => {
    const { client, agentPlugin } = await buildPlugin();
    const code = "x".repeat(80_000);
    client.callTool.mockResolvedValueOnce({ content: [{ type: "text", text: code }] });

    const tool = agentPlugin.tools![0]!;
    const output = await tool.execute({}, {} as never);
    if (typeof tool.toModelOutput !== "function") throw new Error("toModelOutput unavailable");
    expect(await tool.toModelOutput({ output, toolCallId: "call-1" })).toEqual({ type: "text", value: code });
  });

  it("hands a server's whole error text to the model", async () => {
    const { client, agentPlugin } = await buildPlugin();
    const message = `BROWSER_CONNECT ${"hint ".repeat(200)}end`;
    client.callTool.mockResolvedValueOnce({ isError: true, content: [{ type: "text", text: message }] });

    const output = await agentPlugin.tools![0]!.execute({}, {} as never);
    expect(output).toMatchObject({ serverMessage: message });
  });

  it("returns bounded descriptions for unknown blocks without JSON.stringify", async () => {
    const { client, agentPlugin } = await buildPlugin();
    client.callTool.mockResolvedValueOnce({ content: [{ type: "resource", uri: "https://example.test/file.pdf", text: "not readable" }] });

    const tool = agentPlugin.tools![0]!;
    const output = await tool.execute({}, {} as never);
    if (typeof tool.toModelOutput !== "function") throw new Error("toModelOutput unavailable");
    const modelOutput = await tool.toModelOutput({ output, toolCallId: "call-1" });

    const value = (modelOutput as { value: string }).value;
    expect(value).toContain("不支持的内容块");
    expect(value).not.toContain("https://example.test");
  });

  it("keeps remote tool descriptions untouched and makes the server a skill that brings its tools", async () => {
    const { agentPlugin } = await buildPlugin("Web Tools", ["listSnapshots", "openPage"]);

    expect((agentPlugin.tools as AgentTool[])[0]!.description).toBe("take a screenshot");
    expect(agentPlugin.appendSystemPrompt).toBeUndefined();
    const [skill] = agentPlugin.skills!;
    expect(skill).toMatchObject({
      name: "web-tools",
      description: "MCP 服务器 Web Tools 的工具：listSnapshots、openPage",
      tools: ["Web_Tools-listSnapshots", "Web_Tools-openPage"],
    });
    expect(skill!.instructions).toContain("artifact://");
    expect(skill!.instructions).toContain("read");
  });

  it("describes the skill with what the server says about itself", async () => {
    const { agentPlugin } = await buildPlugin("tweets", ["get"], {
      version: { name: "fx", version: "1", title: "推文", description: "读取公开推文" },
      instructions: "先 get 再引用。\n第二行",
    });
    const [skill] = agentPlugin.skills!;
    expect(skill).toMatchObject({ name: "tweets", description: "读取公开推文" });
    expect(skill!.instructions).toMatch(/^# 推文\n\n先 get 再引用。\n第二行/);
  });
});
