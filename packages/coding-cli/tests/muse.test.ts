import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, expect, it } from "vitest";

// The built script, as it runs on the user's computer, against a `muse-cli` that plays Muse's side.
const SCRIPT = fileURLToPath(new URL("../dist/coding.mjs", import.meta.url));

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/**
 * `FAKE_PLAN` is what Muse does after the message: events and approvals, each `after` so many ms. `FAKE_FAIL` is how the
 * CLI fails: `auth` always, `send` once the message went out, `lost` before it did, `approvals` for these alone.
 */
const FAKE_MUSE = `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
const state = process.env.FAKE_STATE;
const fail = process.env.FAKE_FAIL;
const plan = JSON.parse(process.env.FAKE_PLAN || "[]");
const print = (value) => process.stdout.write(JSON.stringify(value));
const leave = (code, text) => { process.stderr.write(text); process.exitCode = code; };
const sentFile = state + "/sent.json";
const sent = () => (fs.existsSync(sentFile) ? JSON.parse(fs.readFileSync(sentFile, "utf8")) : undefined);
const due = (key) => (sent() ? plan.filter((row) => row[key] && Date.now() >= sent().at + row.after) : []);
fs.appendFileSync(state + "/calls.log", JSON.stringify(a) + "\\n");
if (fail === "auth") leave(2, "auth error: auth/check -> 401 (cookies expired? re-export)");
else if (a[0] === "session-start") print({ session_id: "chat-1", title: a[2] });
else if (a[0] === "history") {
  const events = [{ seq: 7, event_name: "message.assistant", payload: { message_id: "old", content: "以前的回复", status: "completed" } }];
  if (sent()) events.push({ seq: 8, event_name: "message.user", payload: { message_id: "u1", content: sent().text } });
  for (const row of due("event")) events.push(row.event);
  print({ chat_events: events.slice(-Number(a[a.indexOf("--limit") + 1])).reverse() });
} else if (a[0] === "send") {
  if (fail !== "lost") fs.writeFileSync(sentFile, JSON.stringify({ at: Date.now(), text: a.at(-1) }));
  if (fail === "send" || fail === "lost") leave(4, "timeout: gateway handshake timed out");
  else print({ sent: true });
} else if (a[1] === "egress.approvals") {
  if (fail === "approvals") leave(3, "gateway error: gateway status=501");
  else print({ pending_approvals: due("approval").filter((row) => Date.now() < sent().at + row.until).map((row) => ({ status: "pending", requested_at_ms: sent().at + row.after, ...row.approval })) });
} else if (a[1] === "chat.cancel") print({ cancelled: !!sent() });
else if (a[1] === "sessions.list") print({ sessions: [
  { session_id: "main", title: "", is_thread: false, updated_at_ms: 9 },
  { session_id: "chat-0", title: "旧的", is_thread: true, updated_at_ms: 1 },
  { session_id: "chat-1", title: "查资料", is_thread: true, updated_at_ms: 5 },
  { session_id: "chat-2", title: "收起的", is_thread: true, archived: true, updated_at_ms: 6 },
] });
else if (a[0] === "download") print([{ path: "sandbox://workspace/a.png", file: a[a.indexOf("-o") + 1] + "/a.png", bytes: 3 }]);
else leave(2, "unknown command");
`;

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), "yib-muse-"));
  dirs.push(root);
  const state = join(root, "state");
  const bin = join(root, "bin");
  await Promise.all([mkdir(state), mkdir(bin)]);
  await writeFile(join(bin, "muse-cli"), FAKE_MUSE);
  await chmod(join(bin, "muse-cli"), 0o755);
  await copyFile(SCRIPT, join(root, "coding.mjs"));
  const script = async (
    args: object,
    { plan = [], fail = "", path = `${bin}${delimiter}${process.env.PATH}` }: { plan?: object[]; fail?: string; path?: string } = {},
  ) => {
    const file = join(root, "args.json");
    await writeFile(file, JSON.stringify({ cli: "muse", pollMs: 10, settleMs: 80, startGraceMs: 1500, skipPermissions: true, ...args }));
    const child = spawn(process.execPath, [join(root, "coding.mjs"), file], {
      env: { ...process.env, HOME: root, PATH: path, FAKE_STATE: state, FAKE_PLAN: JSON.stringify(plan), FAKE_FAIL: fail },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    const lines = output
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    return { code, lines, last: lines.at(-1)!, events: lines.filter((line) => typeof line.type === "string") };
  };
  const calls = async () =>
    (await readFile(join(state, "calls.log"), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  return { root, script, calls };
}

const said = (seq: number, id: string, text: string, extra: object = {}) => ({
  seq,
  event_name: "message.assistant",
  payload: { message_id: id, content: text, status: "completed", ...extra },
});

it("opens a side chat, sends the message once and tells what Muse did until it has answered", async () => {
  const h = await sandbox();
  const plan = [
    { after: 0, event: said(9, "m1", "我先查一下", { metadata: { message_kind: "commentary" } }) },
    { after: 20, event: said(10, "push", "顺便提醒你一件别的事", { reply_to_message_id: "push" }) },
    { after: 40, event: said(11, "m2", "还没写完", { status: undefined }) },
    { after: 300, event: said(11, "m2", "查到了：3 项。") },
    {
      after: 500,
      event: {
        seq: 12,
        event_name: "delta.presentation",
        payload: { id: "p1", message_id: "m3", kind: "image", data: { images: [{ path: "sandbox://workspace/a.png" }] } },
      },
    },
  ];
  const { code, lines, last, events } = await h.script({ cmd: "run", name: "查资料", project: h.root, message: "--查三项资料" }, { plan });
  expect(last).toEqual({ yesimbot: "end", reason: "completed" });
  expect(code).toBe(0);
  expect(lines).toContainEqual({ yesimbot: "session", cli: "muse", id: "chat-1" });
  expect(events).toEqual([
    { type: "muse.note", id: "m1", text: "我先查一下" },
    { type: "muse.reply", id: "m2", text: "查到了：3 项。" },
    { type: "muse.file", path: `${h.root}/a.png` },
  ]);
  const calls = await h.calls();
  expect(calls.filter((args) => args[0] === "send")).toEqual([["send", "--thread", "chat-1", "--", "--查三项资料"]]);
  expect(calls).toContainEqual(["session-start", "--title", "查资料"]);
});

it("goes on in the chat it is given, and shows what waits for the owner's approval until that is gone", async () => {
  const h = await sandbox();
  const plan = [
    { after: 0, event: said(9, "m1", "需要你批准一下。") },
    { after: 0, until: 1500, approval: { approval_id: "a1", display: { short_explanation: "发送一封邮件" } } },
    { after: 1500, event: said(10, "m2", "已经发出。") },
  ];
  const { last, events } = await h.script({ cmd: "run", id: "chat-1", message: "发吧" }, { plan });
  expect(last).toMatchObject({ reason: "completed" });
  expect(events.filter((event) => event.type === "muse.approval")).toEqual([
    { type: "muse.approval", id: "a1", title: "发送一封邮件", done: false },
    { type: "muse.approval", id: "a1", title: "发送一封邮件", done: true },
  ]);
  expect(events.filter((event) => event.type === "muse.reply").map((event) => event.id)).toEqual(["m1", "m2"]);
  expect((await h.calls()).some((args) => args[0] === "session-start")).toBe(false);
});

it("never sends twice: a send that broke is judged by whether the message is in the chat", async () => {
  const plan = [{ after: 0, event: said(9, "m1", "好了。") }];
  const arrived = await sandbox();
  expect((await arrived.script({ cmd: "run", message: "做" }, { plan, fail: "send" })).last).toMatchObject({ reason: "completed" });
  const lost = await sandbox();
  const { last, code } = await lost.script({ cmd: "run", message: "做" }, { plan, fail: "lost" });
  expect(last).toMatchObject({ reason: "failed", detail: expect.stringContaining("没有出现这条消息：timeout") });
  expect(code).toBe(1);
  for (const h of [arrived, lost]) expect((await h.calls()).filter((args) => args[0] === "send")).toHaveLength(1);
});

it("says how to log in when the login is gone, and works without the approvals of an account that has none", async () => {
  const h = await sandbox();
  const { last } = await h.script({ cmd: "run", message: "做" }, { fail: "auth" });
  expect(last).toMatchObject({ reason: "failed", detail: expect.stringContaining("muse-cli auth export") });
  const other = await sandbox();
  const { last: done, lines } = await other.script({ cmd: "run", message: "做" }, { plan: [{ after: 0, event: said(9, "m1", "好了。") }], fail: "approvals" });
  expect(done).toMatchObject({ reason: "completed" });
  expect(lines.filter((line) => line.yesimbot === "diagnostic")).not.toHaveLength(0);
});

it("lists its side chats, reads one, and cancels a turn", async () => {
  const h = await sandbox();
  const list = (await h.script({ cmd: "list" })).last as { sessions: { id: string }[] };
  expect(list.sessions.map((row) => row.id)).toEqual(["chat-1", "chat-0"]);
  expect((await h.script({ cmd: "list", project: "/work" })).last).toMatchObject({ sessions: [] });
  expect((await h.script({ cmd: "read", id: "chat-1" })).last).toMatchObject({ total: 1, messages: [{ role: "assistant", text: "以前的回复" }] });
  expect((await h.script({ cmd: "read", id: "nope" })).last).toMatchObject({ error: "not_found" });
  expect((await h.script({ cmd: "stop", id: "chat-1" })).last).toMatchObject({ stopped: false, reason: "not_running" });
  await h.script({ cmd: "run", id: "chat-1", message: "做" }, { plan: [{ after: 0, event: said(9, "m1", "好了。") }] });
  expect((await h.script({ cmd: "stop", id: "chat-1" })).last).toMatchObject({ stopped: true });
  expect(await h.calls()).toContainEqual(["raw", "chat.cancel", "--body", '{"session_id":"chat-1"}']);
  expect((await h.script({ cmd: "run", id: "chat-1" })).last).toMatchObject({ reason: "refused" });
});

it.skipIf(process.platform === "win32")("is no session at all on a computer without muse-cli", async () => {
  const h = await sandbox();
  expect((await h.script({ cmd: "list" }, { path: "/nowhere" })).last).toMatchObject({ sessions: [] });
  expect((await h.script({ cmd: "run", message: "做" }, { path: "/nowhere" })).last).toMatchObject({
    reason: "failed",
    detail: expect.stringContaining("muse-cli"),
  });
});

it("misses nothing Muse did between two looks, however much that was", async () => {
  const h = await sandbox();
  const plan = Array.from({ length: 70 }, (_, index) => ({ after: 0, event: said(9 + index, `m${index}`, `第 ${index} 条`) }));
  const { last, events } = await h.script({ cmd: "run", id: "chat-1", message: "做" }, { plan });
  expect(last).toMatchObject({ reason: "completed" });
  expect(events.filter((event) => event.type === "muse.reply")).toHaveLength(70);
});
