import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { manualClock } from "@yesimbot/foundation";
import { afterEach, expect, it, vi } from "vitest";

import { GOOGLE_CALLBACK_PATH, type GoogleManager } from "../src/connector.js";
import { extension } from "../src/extension.js";
import { permissions, SCOPES } from "../src/scopes.js";
import { GoogleStore } from "../src/store.js";

const clean: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const off of clean.splice(0).reverse()) await off();
});

const config = { clientId: "test.apps.googleusercontent.com", clientSecret: "secret", redirectUri: `https://bot.example${GOOGLE_CALLBACK_PATH}` };

async function start(accounts: number) {
  const baseDir = await mkdtemp(join(tmpdir(), "yesimbot-google-extension-"));
  clean.push(() => rm(baseDir, { recursive: true, force: true }));
  const tenant = randomUUID();
  const ids = Array.from({ length: accounts }, () => randomUUID());
  if (ids.length) {
    const seeded = await GoogleStore.open(join(baseDir, "data/yesimbot/google"), tenant);
    await seeded.change((state) => {
      state.accounts = ids.map((id, index) => ({
        id,
        subject: `subject-${index}`,
        email: `person${index}@example.com`,
        client: createHash("sha256").update(config.clientId).digest("hex"),
        refreshToken: "refresh",
        accessToken: "access",
        expiresAt: 1_000_000,
        scopes: [...SCOPES.gmail.read],
        connectedAt: 1000,
        needsReconnect: false,
        permissions: permissions(SCOPES.gmail.read),
      }));
    });
  }
  const disposePlugin = vi.fn();
  const use = vi.fn(() => disposePlugin);
  let manager!: GoogleManager;
  const stop = (await extension.start({
    config: extension.parse(config),
    baseDir,
    clock: manualClock(100_000),
    provide: (_name: string, value: GoogleManager) => (manager = value),
    core: { identity: { tenantId: async () => tenant }, agent: { use } },
  } as never)) as () => void;
  clean.push(stop);
  return { ids, use, disposePlugin, manager: () => manager, stop };
}

it("offers no Google tools until an account is connected, and takes them away with the last one", async () => {
  expect((await start(0)).use).not.toHaveBeenCalled();

  // Revoking at Google may fail; the local account is gone either way.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new Error("offline"))),
  );
  const { ids, use, disposePlugin, manager } = await start(2);
  expect(use).toHaveBeenCalledOnce();
  await manager().disconnect(ids[0]!);
  expect(disposePlugin).not.toHaveBeenCalled();
  await manager().disconnect(ids[1]!);
  expect(disposePlugin).toHaveBeenCalledOnce();
  expect(use).toHaveBeenCalledOnce();
});

it("drops the registration when the extension stops", async () => {
  const { use, disposePlugin, stop } = await start(1);
  expect(use).toHaveBeenCalledOnce();
  stop();
  expect(disposePlugin).toHaveBeenCalledOnce();
});
