import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AppError, closeStateDb, configureStorage, manualClock } from "@yesimbot/foundation";
import { afterEach, beforeEach, expect, it } from "vitest";

import { Approvals, type ApprovalRecord } from "../src/approvals/index.js";
import type { ChannelContext } from "../src/channels/index.js";

const context: ChannelContext = { platform: "onebot", type: "guild", guildId: "300", channelId: "300", selfId: "10001" } as ChannelContext;
const call = (args: unknown, actorId = "20001") => ({
  context,
  channel: "guild-onebot-300",
  actorId,
  subject: { kind: "mcp-tool" as const, server: "shop", tool: "create_order", name: "shop-create_order", args },
});

let dataRoot: string;
let decided: ApprovalRecord[];
const open = () => new Approvals(manualClock(Date.UTC(2026, 11, 21)), async (record) => void decided.push(record));

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "yib-approvals-"));
  configureStorage({ dataRoot });
  decided = [];
});

afterEach(async () => {
  closeStateDb();
  await rm(dataRoot, { recursive: true, force: true });
});

it("asks once per call, whoever repeats it, and a newer call of the same person replaces the one waiting", () => {
  const approvals = open();
  const first = approvals.request(call({ item: 1, count: 2 }));
  expect(first).toMatchObject({ status: "pending", code: expect.stringMatching(/^[A-Z2-9]{6}$/), actorId: "20001" });
  // The same arguments in another key order are the same call; another person repeating it finds the same request.
  expect(approvals.request(call({ count: 2, item: 1 })).id).toBe(first.id);
  expect(approvals.current(call({ count: 2, item: 1 }, "20002"))?.id).toBe(first.id);
  const second = approvals.request(call({ item: 1, count: 3 }));
  expect(second.id).not.toBe(first.id);
  expect(approvals.get(first.id)?.status).toBe("superseded");
  expect(approvals.pending().map((record) => record.id)).toEqual([second.id]);
});

it("keeps requests and rules across a restart", () => {
  const asked = open().request(call({ item: 1 }));
  closeStateDb();
  configureStorage({ dataRoot });
  const approvals = open();
  expect(approvals.pending()).toEqual([asked]);
  expect(approvals.current(call({ item: 1 }))).toEqual(asked);
});

it("lets an approved call happen once, tells a console decision to whoever waits, and refuses deciding twice", async () => {
  const approvals = open();
  const asked = approvals.request(call({ item: 1 }));
  await approvals.decide(asked.id, "approve", "console");
  expect(decided.map((record) => [record.id, record.status, record.decidedVia])).toEqual([[asked.id, "approved", "console"]]);
  expect(approvals.use(asked.id)).toBe(true);
  expect(approvals.use(asked.id)).toBe(false);
  expect(approvals.current(call({ item: 1 }))).toBeUndefined();
  await expect(approvals.decide(asked.id, "deny", "console")).rejects.toMatchObject({ code: "approval_decided" });
  await expect(approvals.decide("missing", "deny", "console")).rejects.toBeInstanceOf(AppError);

  // The chat's `确认 <短码>` is the chat's own message: nobody else is told.
  const again = approvals.request(call({ item: 2 }));
  await approvals.decide(again.id, "approve", "chat");
  expect(decided).toHaveLength(1);
  const refused = approvals.request(call({ item: 3 }));
  await approvals.decide(refused.id, "deny", "console");
  expect(decided.at(-1)).toMatchObject({ id: refused.id, status: "denied" });
  expect(approvals.use(refused.id)).toBe(false);
});

it("always allows a tool the owner allowed, until the rule is removed", async () => {
  const approvals = open();
  const changes: number[] = [];
  approvals.subscribe(() => changes.push(1));
  await approvals.decide(approvals.request(call({ item: 1 })).id, "approve", "console", { always: true });
  expect(approvals.allowed("shop", "create_order")).toBe(true);
  expect(approvals.allowed("shop", "cancel_order")).toBe(false);
  const [rule] = approvals.rules();
  expect(rule).toMatchObject({ server: "shop", tool: "create_order" });
  approvals.removeRule(rule!.id);
  expect(approvals.allowed("shop", "create_order")).toBe(false);
  expect(changes.length).toBe(3);
});
