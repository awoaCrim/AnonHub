import { describe, expect, it, vi } from "vitest";

import { STICKER_TRASH_PATH } from "../src/shared/stickers.js";
import { installStickers } from "../src/webui/stickers.js";
import { createStickerTrash, stickerImageUrl } from "../web/src/state/sticker-trash";

type Http = {
  headers: Record<string, string>;
  status: number;
  body?: unknown;
  query: Record<string, string>;
  set(name: string, value: string): void;
  get(name: string): string;
  request: { body?: unknown };
};

const id = "a".repeat(64);
const row = { scopeKey: "global", id, category: "meme", description: "猫摊手，无奈", deletedAt: "2026-11-29T00:00:00.000Z" };

function server(service?: object, session: { role: string } | null = { role: "owner" }, sameOrigin = true) {
  const routes = new Map<string, (http: Http) => Promise<void> | void>();
  const ctx = {
    get: (name: string) => (name === "yesimbotStickers" ? service : undefined),
    server: {
      get: (path: string, handler: (http: Http) => void) => routes.set(`GET ${path}`, handler),
      post: (path: string, handler: (http: Http) => Promise<void>) => routes.set(`POST ${path}`, handler),
    },
  };
  installStickers(ctx as never, { sessionFromCookie: () => session ?? undefined, sameOrigin: () => sameOrigin } as never);
  return async (route: string, options: { body?: unknown; query?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = {};
    const http: Http = {
      headers,
      status: 200,
      query: options.query ?? {},
      set: (name, value) => {
        headers[name] = value;
      },
      get: (name) => (name === "content-type" ? "application/json" : ""),
      request: { body: options.body },
    };
    await routes.get(route)!(http);
    return http;
  };
}

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("sticker recycle bin routes", () => {
  it("lists what the model deleted for the owner, and says unavailable when the module is not running", async () => {
    const call = server({ listTrashed: async () => [row] });
    expect((await call(`GET ${STICKER_TRASH_PATH}`)).body).toEqual({ available: true, items: [row] });
    expect((await server()(`GET ${STICKER_TRASH_PATH}`)).body).toEqual({ available: false });
    const member = await server({ listTrashed: async () => [row] }, { role: "member" })(`GET ${STICKER_TRASH_PATH}`);
    expect([member.status, member.body]).toEqual([403, { message: "owner_required" }]);
    const anonymous = await server({ listTrashed: async () => [row] }, null)(`GET ${STICKER_TRASH_PATH}`);
    expect(anonymous.status).toBe(401);
  });

  it("restores and purges one sticker by scope and exact id, from the same origin only", async () => {
    const service = { restore: vi.fn(async () => 1), purge: vi.fn(async () => ({ removed: 1 })) };
    const call = server(service);
    expect((await call(`POST ${STICKER_TRASH_PATH}/restore`, { body: { scopeKey: "global", id } })).body).toEqual({ ok: true });
    expect(service.restore).toHaveBeenCalledWith("global", id);
    expect((await call(`POST ${STICKER_TRASH_PATH}/purge`, { body: { scopeKey: "global", id } })).body).toEqual({ ok: true });
    expect(service.purge).toHaveBeenCalledWith("global", id);

    for (const body of [{ scopeKey: "global", id: "short" }, { scopeKey: "", id }, { scopeKey: "global", id, extra: 1 }, { id }]) {
      const bad = await call(`POST ${STICKER_TRASH_PATH}/purge`, { body });
      expect([bad.status, bad.body]).toEqual([400, { message: "invalid_request" }]);
    }
    expect(service.purge).toHaveBeenCalledOnce();
    const crossSite = await server(service, { role: "owner" }, false)(`POST ${STICKER_TRASH_PATH}/purge`, { body: { scopeKey: "global", id } });
    expect([crossSite.status, crossSite.body]).toEqual([403, { message: "same_origin_required" }]);
    expect(service.purge).toHaveBeenCalledOnce();
  });

  it("answers a sticker that is not in the bin with 404, and a stopped module with 409", async () => {
    const missing = Object.assign(new Error("gone"), { code: "sticker_not_found" });
    const call = server({ restore: async () => Promise.reject(missing) });
    const http = await call(`POST ${STICKER_TRASH_PATH}/restore`, { body: { scopeKey: "global", id } });
    expect([http.status, http.body]).toEqual([404, { message: "sticker_not_found" }]);
    const stopped = await server()(`POST ${STICKER_TRASH_PATH}/restore`, { body: { scopeKey: "global", id } });
    expect([stopped.status, stopped.body]).toEqual([409, { message: "stickers_unavailable" }]);
  });

  it("serves the picture of a binned sticker as an image, and 404 for anything else", async () => {
    const call = server({ image: async (_scope: string, wanted: string) => (wanted === id ? { bytes: png, mime: "image/png" } : null) });
    const found = await call(`GET ${STICKER_TRASH_PATH}/image`, { query: { scope: "global", id } });
    expect(found.headers["Content-Type"]).toBe("image/png");
    expect(Buffer.isBuffer(found.body)).toBe(true);
    const missing = await call(`GET ${STICKER_TRASH_PATH}/image`, { query: { scope: "global", id: "b".repeat(64) } });
    expect([missing.status, missing.body]).toEqual([404, { message: "sticker_not_found" }]);
    expect((await call(`GET ${STICKER_TRASH_PATH}/image`, { query: { scope: "global", id: "x" } })).status).toBe(404);
  });
});

describe("sticker recycle bin state", () => {
  it("drops one row after a restore or purge without reloading the list, and keeps it when the call fails", async () => {
    const other = { ...row, id: "b".repeat(64) };
    const request = vi.fn(async (path: string) => (path === STICKER_TRASH_PATH ? { available: true, items: [row, other] } : { ok: true }));
    const control = createStickerTrash({ request: request as never });
    await control.load();
    expect(await control.restore(row)).toBe(true);
    expect(control.state.trash).toEqual({ available: true, items: [other] });
    expect(request).toHaveBeenCalledTimes(2);
    request.mockRejectedValueOnce(new Error("network"));
    expect(await control.purge(other)).toBe(false);
    expect(control.state.trash).toEqual({ available: true, items: [other] });
    expect(control.state.error).toBe("操作没有成功，请稍后重试。");
    expect(stickerImageUrl(row)).toBe(`${STICKER_TRASH_PATH}/image?scope=global&id=${id}`);
  });
});
