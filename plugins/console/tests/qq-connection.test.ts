import { defineModuleConfig } from "@yesimbot/foundation";
import { beforeEach, expect, it, vi } from "vitest";
import { z } from "zod/v4";

import { setBuiltinProgram } from "../src/builtin-programs.js";
import { installQQConnection, qqExternal } from "../src/qq-connection.js";
import { QQPresence } from "../src/qq-presence.js";

vi.mock("../src/builtin-programs.js", () => ({ setBuiltinProgram: vi.fn(async () => {}) }));
const program = vi.mocked(setBuiltinProgram);
beforeEach(() => program.mockReset().mockResolvedValue(undefined));

const record = Symbol.for("koishi.loader.record");
type Route = (http: Record<string, unknown>) => Promise<void> | void;

// User, 2026-12-01: QQ and WeChat each take a built-in or an external backend.
function fixture(externalOnly = false) {
  const config = { plugins: { "adapter-onebot": { selfId: "10001", protocol: "ws-reverse", path: "/onebot/secret-path" } as Record<string, unknown> } };
  const routes = new Map<string, Route>();
  const reload = vi.fn(async () => ({ isActive: true }));
  const ctx = {
    baseDir: "/nonexistent",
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
      resolve: vi.fn(async () => ({
        moduleConfig: defineModuleConfig("adapter-onebot", z.looseObject({ token: z.string().optional().meta({ secret: true }) })),
      })),
      reload,
      unload: vi.fn(),
      writeConfig: vi.fn(async () => {}),
    },
  };
  const presence = new QQPresence();
  installQQConnection(ctx as never, { requireOwner: () => true, sameOrigin: () => true } as never, presence, externalOnly);
  const call = async (method: "GET" | "POST", body?: unknown) => {
    const http: Record<string, unknown> = { status: 200, request: { body }, get: (name: string) => (name === "content-type" ? "application/json" : "") };
    await routes.get(`${method} /yesimbot/qq/connection`)!(http);
    return http;
  };
  return { ctx, config, presence, reload, call };
}

it("switches QQ to an external client with a token of its own, stopping the built-in NapCat first", async () => {
  const { ctx, config, presence, reload, call } = fixture();
  presence.update({ offline: true, accountId: "10001" });
  expect((await call("GET")).body).toEqual({ mode: "builtin" });

  const external = await call("POST", { mode: "external" });
  const token = config.plugins["adapter-onebot"].token as string;
  expect(token).toMatch(/^[0-9a-f]{64}$/);
  expect(external.body).toEqual({ mode: "external", path: "/onebot/secret-path", token });
  expect(config.plugins["adapter-onebot"]).toMatchObject({ selfId: "10001", mode: "external" });
  expect(program).toHaveBeenCalledWith("napcat", false);
  expect(program.mock.invocationCallOrder[0]).toBeLessThan(reload.mock.invocationCallOrder[0]!);
  expect(qqExternal(ctx as never)).toBe(true);
  expect(presence.isOffline("10001")).toBe(false);

  // Back and forth keeps the token the external client was given.
  expect((await call("POST", { mode: "builtin" })).body).toEqual({ mode: "builtin" });
  expect(program).toHaveBeenLastCalledWith("napcat", true);
  await call("POST", { mode: "external" });
  expect(config.plugins["adapter-onebot"].token).toBe(token);
});

it("keeps QQ on the built-in NapCat when the switch cannot be saved, and refuses an unknown mode", async () => {
  const { config, reload, call } = fixture();
  reload.mockRejectedValueOnce(new Error("reload_failed"));
  expect((await call("POST", { mode: "external" })).status).toBe(502);
  expect(program.mock.calls).toEqual([
    ["napcat", false],
    ["napcat", true],
  ]);
  expect(config.plugins["adapter-onebot"].mode).not.toBe("external");
  expect((await call("POST", { mode: "napcat" })).status).toBe(400);
});

// User, 2026-12-08: the desktop app has no NapCat of its own, so its QQ is only ever external.
it("keeps the desktop app's QQ external", async () => {
  const { config, call } = fixture(true);
  expect((await call("POST", { mode: "external" })).status).toBe(200);
  expect((await call("POST", { mode: "builtin" })).status).toBe(400);
  expect(config.plugins["adapter-onebot"].mode).toBe("external");
});
