import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { logger } from "@yesimbot/foundation";
import { afterEach, expect, it, vi } from "vitest";

import { LogFanout } from "../src/logs.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

// Production, 2026-12: what went wrong before a restart was gone, and the bot could not read the log at all.
it("keeps the records a day to a file, reads them back by time, level, scope and text, and drops days past keepDays", async () => {
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const directory = await mkdtemp(join(tmpdir(), "yib-logs-"));
  dirs.push(directory);
  await writeFile(join(directory, "2000-01-01.jsonl"), "");
  const logs = new LogFanout();
  logs.configure(2, { directory, keepDays: 2 });
  const start = Date.now();
  logger("yesimbot.mcp-client").warn("server.connect_failed", { server: "docs" });
  logger("yesimbot.mcp-client").info("server.connected", { server: "shop" });
  logger("host").debug("host.ticked");
  logger("host").error("host.failed", { reason: "disk full" });
  await logs.close();

  const events = async (query: Parameters<LogFanout["read"]>[0]) => (await logs.read(query)).map((record) => record.event);
  expect(await events({ since: start - 1000 })).toEqual(["server.connect_failed", "server.connected", "host.failed"]);
  expect(await events({ since: start - 1000, level: "warn" })).toEqual(["server.connect_failed", "host.failed"]);
  expect(await events({ since: start - 1000, scope: "yesimbot.mcp" })).toEqual(["server.connect_failed", "server.connected"]);
  expect(await events({ since: start - 1000, text: "disk full" })).toEqual(["host.failed"]);
  expect(await events({ since: start + 60_000 })).toEqual([]);
  await vi.waitFor(async () => expect(await readdir(directory)).toEqual([`${new Date(start).toISOString().slice(0, 10)}.jsonl`]));
});
