import { defineModuleConfig } from "@yesimbot/foundation";
import { beforeEach, expect, it, vi } from "vitest";
import { z } from "zod/v4";

import { setBuiltinProgram } from "../src/builtin-programs.js";
import { installWechatConnection } from "../src/wechat-connection.js";
import { bridgeDaemon } from "../src/wechat-login.js";

vi.mock("../src/builtin-programs.js", () => ({ setBuiltinProgram: vi.fn(async () => {}) }));
const program = vi.mocked(setBuiltinProgram);
beforeEach(() => program.mockReset().mockResolvedValue(undefined));

const record = Symbol.for("koishi.loader.record");
type Route = (http: Record<string, unknown>) => Promise<void> | void;
const TOKEN = "t".repeat(40);
const schema = z.looseObject({
  mode: z.enum(["builtin", "external"]).default("builtin"),
  external: z.looseObject({ endpoint: z.string().default(""), token: z.string().default("").meta({ secret: true }) }).prefault({}),
  endpoint: z.string().default("http://127.0.0.1:6174"),
  tokenFile: z.string().default("data/agent-wechat/api-token"),
  account: z.string().default("bot"),
});

// User, 2026-12-01: QQ and WeChat each take a built-in or an external backend.
function fixture(externalOnly = false) {
  const config = { plugins: { "adapter-wechat-bridge": { allowedRooms: ["1@chatroom"] } as Record<string, unknown> } };
  const routes = new Map<string, Route>();
  const reload = vi.fn(async () => ({ isActive: true }));
  const ctx = {
    baseDir: "/state",
    lifecycle: { flush: vi.fn(async () => {}) },
    server: {
      get: (path: string, route: Route) => routes.set(`GET ${path}`, route),
      post: (path: string, route: Route) => routes.set(`POST ${path}`, route),
    },
    loader: {
      config,
      entry: { scope: { [record]: {} } },
      writable: true,
      isTruthyLike: (value: unknown) => value !== false,
      resolve: vi.fn(async () => ({ moduleConfig: defineModuleConfig("adapter-wechat-bridge", schema) })),
      reload,
      unload: vi.fn(),
      writeConfig: vi.fn(async () => {}),
    },
  };
  installWechatConnection(ctx as never, { requireOwner: () => true, sameOrigin: () => true } as never, externalOnly);
  const call = async (method: "GET" | "POST", body?: unknown) => {
    const http: Record<string, unknown> = { status: 200, request: { body }, get: (name: string) => (name === "content-type" ? "application/json" : "") };
    await routes.get(`${method} /yesimbot/wechat/connection`)!(http);
    return http;
  };
  return { ctx, config, reload, call };
}

it("points WeChat at an external agent-wechat, never sends its token back, and keeps it for the next switch", async () => {
  const { ctx, config, reload, call } = fixture();
  expect((await call("GET")).body).toEqual({ mode: "builtin", token: false });

  const saved = await call("POST", { mode: "external", endpoint: "https://wx.example.test", token: TOKEN });
  expect(saved.body).toEqual({ mode: "external", endpoint: "https://wx.example.test", token: true });
  expect(config.plugins["adapter-wechat-bridge"]).toEqual({
    allowedRooms: ["1@chatroom"],
    mode: "external",
    external: { endpoint: "https://wx.example.test", token: TOKEN },
  });
  expect(program).toHaveBeenCalledWith("agent-wechat", false);
  expect(program.mock.invocationCallOrder[0]).toBeLessThan(reload.mock.invocationCallOrder[0]!);
  // The console's login signs in on the same daemon.
  expect((await bridgeDaemon(ctx as never)).api.endpoint.href).toBe("https://wx.example.test/");

  await call("POST", { mode: "builtin" });
  expect(program).toHaveBeenLastCalledWith("agent-wechat", true);
  expect((await bridgeDaemon(ctx as never)).api.endpoint.href).toBe("http://127.0.0.1:6174/");
  expect((await call("POST", { mode: "external" })).body).toEqual({ mode: "external", endpoint: "https://wx.example.test", token: true });
});

it("refuses an address that would send the token in the clear, and a short or missing token, before stopping anything", async () => {
  const { call } = fixture();
  for (const [body, message] of [
    [{ mode: "external", endpoint: "http://wx.example.test", token: TOKEN }, "wechat_endpoint_invalid"],
    [{ mode: "external", token: TOKEN }, "wechat_endpoint_invalid"],
    [{ mode: "external", endpoint: "https://wx.example.test", token: "short" }, "wechat_token_invalid"],
    [{ mode: "external", endpoint: "https://wx.example.test" }, "wechat_token_invalid"],
  ] as const)
    expect(await call("POST", body)).toMatchObject({ status: 400, body: { message } });
  expect(program).not.toHaveBeenCalled();
  // Through a tunnel on this machine, plain http is fine.
  expect((await call("POST", { mode: "external", endpoint: "http://127.0.0.1:16174", token: TOKEN })).body).toMatchObject({ mode: "external" });
});

// User, 2026-12-08: the desktop app has no agent-wechat of its own, so its WeChat is only ever external.
it("keeps the desktop app's WeChat external", async () => {
  const { config, call } = fixture(true);
  expect((await call("POST", { mode: "external", endpoint: "https://wx.example.test", token: TOKEN })).status).toBe(200);
  expect((await call("POST", { mode: "builtin" })).body).toEqual({ message: "wechat_connection_invalid" });
  expect(config.plugins["adapter-wechat-bridge"].mode).toBe("external");
});
