import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeStateDb, configureStorage } from "@yesimbot/foundation";
import { afterEach, beforeEach, expect, it } from "vitest";

import { REPLY_TIME_DAYS, ReplyTimeLog } from "../src/reply-times.js";

const NOW = Date.parse("2026-08-10T00:00:00Z");
let root: string;
let now: number;

const timing = (turnId: string, firstReplyMs: number | undefined, extra: object = {}) => ({
  turnId,
  receivedAt: now,
  ...(firstReplyMs === undefined ? {} : { firstReplyMs }),
  totalMs: 99_000,
  heldMs: 100,
  queuedMs: 0,
  contextMs: 50,
  modelMs: 700,
  toolsMs: 0,
  sendMs: 150,
  ...extra,
});

beforeEach(async () => {
  now = NOW;
  root = await mkdtemp(join(tmpdir(), "reply-times-"));
  configureStorage({ dataRoot: root });
});

afterEach(async () => {
  closeStateDb();
  await rm(root, { recursive: true, force: true });
});

it("sums up how long first replies took, slowest first, without the turns that sent nothing", () => {
  const log = new ReplyTimeLog({ now: () => now } as never);
  expect(log.summary()).toBeNull();
  for (let n = 1; n <= 10; n++) log.record(timing(`t${n}`, n * 1000));
  log.record(timing("quiet", undefined));
  log.record(timing("slow", 60_000, { slowestTool: { name: "computer_exec", ms: 50_000 } }));
  expect(log.summary()).toMatchObject({
    count: 11,
    medianMs: 6000,
    p90Ms: 10_000,
    parts: { heldMs: 1100, modelMs: 7700 },
    slowest: [{ firstReplyMs: 60_000, slowestTool: { name: "computer_exec", ms: 50_000 } }, { firstReplyMs: 10_000 }, { firstReplyMs: 9000 }],
  });
});

it("forgets replies older than the days it sums up", () => {
  const log = new ReplyTimeLog({ now: () => now } as never);
  log.record(timing("old", 1000));
  now += REPLY_TIME_DAYS * 86_400_000 + 1;
  log.record(timing("new", 2000));
  expect(log.summary()).toMatchObject({ count: 1, medianMs: 2000 });
});
