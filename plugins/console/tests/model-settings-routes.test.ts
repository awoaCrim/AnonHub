import { describe, expect, it, vi } from "vitest";

import { moduleConfig as providerConfig } from "../../../providers/model-provider/src/index.js";
import { ModelSettingsStore } from "../src/model-settings.js";

// User, 2026-12-17: the 子 bots' model routes are named, global, and use their models in order.
function fixture() {
  const core: Record<string, unknown> = { chatModel: "main:chat" };
  const connection = { id: "main", type: "openai", apiKey: "private-key", baseURL: "https://models.test/v1", chatModels: [{ id: "chat" }, { id: "worker" }] };
  const config = { plugins: { "yesimbot:core": core, "yesimbot-model-provider:p": { connections: [connection] } } };
  const ctx = {
    lifecycle: { flush: vi.fn(async () => {}) },
    get: () => ({}),
    registry: { values: () => [] },
    loader: {
      config,
      writable: true,
      entry: { scope: { [Symbol.for("koishi.loader.record")]: {} } },
      isTruthyLike: () => true,
      writeConfig: vi.fn(async () => {}),
      reload: vi.fn(async (_parent: unknown, key: string, value: unknown) => {
        Object.assign(config.plugins, { [key]: structuredClone(value) });
        return { isActive: true };
      }),
      resolve: async () => ({ moduleConfig: providerConfig }),
    },
  };
  return { store: new ModelSettingsStore(ctx as never), config };
}

describe("子 bot model routes", () => {
  it("saves routes in order into Core's settings and reads them back", async () => {
    const { store, config } = fixture();
    expect(store.read().taskRoutes).toEqual([]);
    const saved = await store.save({ ...store.read(), taskRoutes: [{ name: " 编码 ", models: ["main:worker", "main:chat"] }] });
    expect(saved.taskRoutes).toEqual([{ name: "编码", models: ["main:worker", "main:chat"] }]);
    expect(config.plugins["yesimbot:core"]).toMatchObject({ taskRoutes: [{ name: "编码", models: ["main:worker", "main:chat"] }] });
  });

  it.each([
    [[{ name: "a:b", models: ["main:chat"] }]],
    [[{ name: "编码", models: [] }]],
    [[{ name: "编码", models: ["main:chat", "main:chat"] }]],
    [
      [
        { name: "编码", models: ["main:chat"] },
        { name: "编码", models: ["main:worker"] },
      ],
    ],
    [[{ name: "编码", models: ["main:gone"] }]],
  ])("refuses %j", async (taskRoutes) => {
    const { store } = fixture();
    await expect(store.save({ ...store.read(), taskRoutes })).rejects.toMatchObject({ status: 400 });
    expect(store.read().taskRoutes).toEqual([]);
  });
});
