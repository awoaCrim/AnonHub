import { expect, it, vi } from "vitest";

import type { HttpContext } from "../src/webui/plugins.js";

const cards = vi.hoisted(() => ({
  snapshot: vi.fn(async () => ({ cards: [{ id: "aoi", name: "葵" }] })),
  mutate: vi.fn(async () => ({ cards: [] })),
}));
vi.mock("../src/characters/store.js", () => ({
  CardError: class extends Error {},
  CharacterCards: class {
    snapshot = cards.snapshot;
    mutate = cards.mutate;
  },
}));
vi.mock("../src/admin-auth.js", () => ({ readAdminLoginBody: async () => ({ path: "role", revision: "r1", id: "aoi" }) }));
vi.mock("../src/webui/plugins.js", () => ({ authorizeOwner: () => true }));

it("tells who was removed by name once the card is gone, and saves nothing", async () => {
  const { installCharacters } = await import("../src/webui/characters.js");
  const routes = new Map<string, (http: HttpContext) => Promise<void>>();
  const saved = vi.fn(async () => {});
  const removed = vi.fn(async () => {});
  installCharacters(
    { server: { get: () => {}, post: (path: string, fn: (http: HttpContext) => Promise<void>) => routes.set(path, fn) } } as never,
    {} as never,
    {} as never,
    saved,
    removed,
  );
  await routes.get("/yesimbot/api/v1/characters/remove")!({} as HttpContext);
  expect(cards.mutate).toHaveBeenCalledWith("r1", "role", "remove", { path: "role", revision: "r1", id: "aoi" });
  expect(removed.mock.calls).toEqual([["aoi", "葵"]]);
  expect(saved).not.toHaveBeenCalled();
});
