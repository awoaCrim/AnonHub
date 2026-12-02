import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { installDefaultHeartbeat } from "../src/webui/default-heartbeat.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const web = { type: "direct", platform: "web", selfId: "bot", userId: "owner", channelId: "owner" } as const;

async function instance(rows: { purpose: string; platform: string }[] = [], chatModel: string | undefined = "test:model") {
  const baseDir = await mkdtemp(join(tmpdir(), "yib-heartbeat-"));
  dirs.push(baseDir);
  const manager = { list: vi.fn(async () => rows), create: vi.fn(async (_scope: unknown, _input: unknown) => {}) };
  const scope = { yesimbot: { config: { chatModel } }, get: () => manager };
  const ctx = { baseDir, clock: { now: () => 1000 }, inject: (_deps: unknown, callback: (scope: unknown) => void) => callback(scope) };
  return { manager, start: () => installDefaultHeartbeat(ctx as never, async () => web) };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

it("makes one heartbeat in the web chat, and never again after the owner deleted it", async () => {
  const f = await instance();
  f.start();
  await vi.waitFor(() => expect(f.manager.create).toHaveBeenCalledOnce());
  expect(f.manager.create.mock.calls[0]).toEqual([web, expect.objectContaining({ purpose: "heartbeat", delivery: "silent", cron: "*/30 * * * *" })]);
  await settled();
  f.start();
  await settled();
  expect(f.manager.create).toHaveBeenCalledOnce();
});

it("keeps the web chat's own heartbeat, ignores one of another chat, and waits for a model", async () => {
  const own = await instance([{ purpose: "heartbeat", platform: "web" }]);
  own.start();
  const other = await instance([{ purpose: "heartbeat", platform: "onebot" }]);
  other.start();
  const bare = await instance([], "");
  bare.start();
  await vi.waitFor(() => expect(other.manager.create).toHaveBeenCalledOnce());
  await settled();
  expect(own.manager.create).not.toHaveBeenCalled();
  expect(bare.manager.list).not.toHaveBeenCalled();
});
