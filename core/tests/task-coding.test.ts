import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AgentTool } from "@yesimbot/agent-runtime";
import { codingScript } from "@yesimbot/coding-cli";
import { afterEach, expect, it, vi } from "vitest";

import { TASK_ERRORS, taskError } from "../src/tasks/errors.js";
import { ExecutorStream, followJob, scriptCommand, type ComputerShell, type ShellJob } from "../src/tasks/executor.js";
import { Tasks } from "../src/tasks/manager.js";
import { waitForTask } from "./helpers/wait.js";

// Owner's decision: the main bot manages the Claude Code / Codex sessions on the owner's computer; the task machinery
// carries a send or a watch, and the way the turn ended is reported to the conversation.
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const origin = { channel: "channel-a", session: "first.jsonl" };
const COMPUTER = "0b0d6c4e-6a53-4d6e-9f3b-2f3a8f0f8a11";
const SESSION = "11111111-aaaa-4bbb-8ccc-222222222222";
const execution = (toolCallId: string) => ({ turnId: `turn-${toolCallId}`, toolCallId, messages: [] }) as never;
const lines = (...events: object[]) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";
const end = (reason: string, detail?: string) => ({ yesimbot: "end", reason, ...(detail ? { detail } : {}) });
const sending = { yesimbot: "sending" };
const text = (value: string) => ({ type: "assistant", sessionId: SESSION, message: { role: "assistant", content: [{ type: "text", text: value }] } });
const tool = (id: string, name: string, input: object) => ({
  type: "assistant",
  sessionId: SESSION,
  message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
});
const result = (id: string, content: string) => ({
  type: "user",
  sessionId: SESSION,
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: false }] },
});

/** A computer's shell: each job shows one more line of its script with every read, and ends after the last when it has an exit code. */
class FakeShell implements ComputerShell {
  platform = "linux" as const;
  files = new Map<string, string>();
  commands: string[] = [];
  stopped: string[] = [];
  jobs = new Map<string, { output: Buffer; shown: number; exitCode?: number; stopped?: boolean }>();
  /** What the script prints for the arguments it was given; `exitCode` undefined: it never ends. */
  respond: (args: Record<string, unknown>) => { output: string; exitCode?: number } = () => ({ output: "", exitCode: 0 });
  /** The arguments of every job started, in order. */
  runs: Record<string, unknown>[] = [];
  written: string[] = [];
  async has(name: string) {
    return this.files.has(name);
  }
  async write(path: string, text: string) {
    this.written.push(path);
    this.files.set(path, text);
  }
  async start(command: string) {
    this.commands.push(command);
    const argsFile = command.split(" ").at(-1)!;
    const args = JSON.parse(this.files.get(argsFile)!) as Record<string, unknown>;
    this.runs.push(args);
    const next = this.respond(args);
    const id = `00000000-0000-4000-8000-${String(this.jobs.size).padStart(12, "0")}`;
    this.jobs.set(id, { output: Buffer.from(next.output), shown: 0, ...(next.exitCode === undefined ? {} : { exitCode: next.exitCode }) });
    return id;
  }
  async read(id: string, offset: number): Promise<ShellJob | undefined> {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    // Up to the next line end beyond what was shown.
    const end = job.output.indexOf("\n", Math.max(job.shown, offset));
    job.shown = end < 0 ? job.output.length : end + 1;
    const done = job.stopped || (job.exitCode !== undefined && job.shown >= job.output.length);
    await new Promise((resolve) => setTimeout(resolve, 5));
    return {
      state: job.stopped ? "stopped" : done ? "exited" : "running",
      ...(done && !job.stopped ? { exitCode: job.exitCode } : {}),
      ...(job.stopped ? { stopReason: "stopped" } : {}),
      output: job.output.subarray(offset, job.shown).toString("utf8"),
      from: offset,
      to: job.shown,
      omitted: 0,
      total: job.output.length,
    };
  }
  async stop(id: string) {
    this.stopped.push(id);
    const job = this.jobs.get(id);
    if (job) job.stopped = true;
  }
}

async function harness(shell = new FakeShell(), options: { computer?: string; connected?: (signal: AbortSignal) => Promise<void> } = { computer: COMPUTER }) {
  const path = await mkdtemp(join(tmpdir(), "yib-task-coding-"));
  dirs.push(path);
  const notify = vi.fn(async () => "delivered" as const);
  const make = () =>
    new Tasks(path, {
      prepare: async () => {
        throw new Error("a coding task never builds Core's worker");
      },
      currentComputer: async () => options.computer,
      // Calls of an aborted run fail, as the computer's do.
      shell: async (_on: unknown, _device: string, signal: AbortSignal): Promise<ComputerShell> => ({
        platform: shell.platform,
        has: (name) => shell.has(name),
        write: (path, content) => shell.write(path, content),
        start: (command) => shell.start(command),
        read: async (job, offset, waitMs) => {
          signal.throwIfAborted();
          const view = await shell.read(job, offset, waitMs);
          signal.throwIfAborted();
          return view;
        },
        stop: (job) => shell.stop(job),
      }),
      ...(options.connected ? { connected: (_device: string, signal: AbortSignal) => options.connected!(signal) } : {}),
      notify,
      diagnostic: vi.fn(),
      changed: vi.fn(),
    });
  const manager = make();
  await manager.start();
  const tools = manager.plugin(origin).tools as AgentTool[];
  const named = (name: string) => tools.find((item) => item.name === name)!;
  const status = async (id: string) => (await manager.store.get(id))?.status;
  return {
    manager,
    shell,
    make,
    notify,
    status,
    sessions: named("coding_sessions"),
    read: named("coding_session_read"),
    send: named("coding_session_send"),
    update: named("task_control"),
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;
const sendNew = (h: Harness, extra: object = {}, call = "s1") =>
  h.send.execute({ cli: "claude", project: "/work/app", message: "做点事", ...extra }, execution(call)) as Promise<{ id: string }>;
const sendTo = (h: Harness, extra: object = {}, call = "s2") =>
  h.send.execute({ id: SESSION, cli: "claude", message: "接着做", ...extra }, execution(call)) as Promise<{ id: string }>;

it("lists sessions of both CLIs through the script on the computer, with states in words and no cache left out", async () => {
  const h = await harness();
  const soon = Date.now() + 25 * 60_000;
  h.shell.respond = () => ({
    output: lines({
      yesimbot: "result",
      sessions: [
        { id: SESSION, cli: "claude", name: "修登录页", project: "/work/app", state: "idle", lastActivity: Date.now() - 60_000, cacheExpiresAt: soon },
        { id: "thread-9", cli: "codex", name: "写脚本", project: "/work/tool", state: "terminal", lastActivity: Date.now() - 3_600_000 },
      ],
      quota: { claude: "Current session: 2% used", codex: null },
    }),
    exitCode: 0,
  });
  try {
    const listed = (await h.sessions.execute({ project: "/work/app" }, execution("l"))) as {
      sessions: Record<string, unknown>[];
      quota: Record<string, string>;
    };
    expect(listed.sessions[0]).toMatchObject({ id: SESSION, cli: "claude", name: "修登录页", state: "后台空闲", cacheMinutesLeft: 25 });
    expect(listed.sessions[1]).toMatchObject({ state: "开在主人的终端里" });
    expect(listed.sessions[1]).not.toHaveProperty("cacheExpiresAt");
    expect(listed.quota).toEqual({ claude: "Current session: 2% used", codex: "没有额度数据" });
    expect(h.shell.runs[0]).toEqual({ cmd: "list", project: "/work/app" });
    // The script file is the one Core ships, run through the client's own Node, and written once.
    expect([...h.shell.files.values()]).toContain(codingScript());
    expect(h.shell.commands[0]).toMatch(/^ELECTRON_RUN_AS_NODE=1 "\$YESIMBOT_NODE" yesimbot-coding-[0-9a-f]{12}\.mjs yesimbot-coding-[\w-]+\.json$/);
    await h.sessions.execute({}, execution("l2"));
    expect(h.shell.written.filter((name) => name.endsWith(".mjs"))).toHaveLength(1);
  } finally {
    await h.manager.stop();
  }
});

it("reads a session's messages, and says when the session is not there", async () => {
  const h = await harness();
  h.shell.respond = (args) => ({
    output: lines(
      args.id === SESSION
        ? {
            yesimbot: "result",
            total: 3,
            before: 0,
            older: 1,
            messages: [
              { role: "user", at: "2026-12-15T10:00:00.000Z", text: "你好" },
              { role: "assistant", text: "好" },
            ],
          }
        : { yesimbot: "result", error: "not_found" },
    ),
    exitCode: 0,
  });
  try {
    expect(await h.read.execute({ id: SESSION, cli: "claude", limit: 2 }, execution("r"))).toMatchObject({
      total: 3,
      older: 1,
      messages: [
        { role: "user", text: "你好", at: expect.stringContaining("2026") },
        { role: "assistant", text: "好" },
      ],
    });
    expect(h.shell.runs[0]).toEqual({ cmd: "read", cli: "claude", id: SESSION, limit: 2 });
    expect(await h.read.execute({ id: "nope", cli: "codex" }, execution("r2"))).toMatchObject({ status: "rejected", code: "coding_session_not_found" });
  } finally {
    await h.manager.stop();
  }
});

it("sends a message into a session as a task whose steps and report come from the turn", async () => {
  const h = await harness();
  const soon = Date.now() + 45 * 60_000;
  h.shell.respond = () => ({
    output: lines(
      { yesimbot: "session", cli: "claude", id: SESSION },
      tool("t1", "Bash", { command: "ls" }),
      result("t1", "a.ts"),
      tool("t2", "Edit", { file_path: "/work/app/a.ts" }),
      result("t2", "ok"),
      text("改好了 a.ts。"),
      { yesimbot: "info", cacheExpiresAt: soon, quota: "Current session: 4% used" },
      end("completed"),
    ),
    exitCode: 0,
  });
  try {
    const task = await sendNew(h, { name: "新会话" });
    await waitForTask(async () => expect(await h.status(task.id)).toBe("succeeded"));
    const record = (await h.manager.store.get(task.id))!;
    expect(h.shell.runs[0]).toEqual({ cmd: "run", cli: "claude", project: "/work/app", name: "新会话", message: "做点事", skipPermissions: true });
    expect(record.coding).toMatchObject({ cli: "claude", project: "/work/app", session: SESSION, deviceId: COMPUTER });
    expect(record.codingJob).toBeUndefined();
    expect(record.result).toContain("Claude Code 会话「新会话」（/work/app）这一轮完成了");
    expect(record.result).toContain("最后的回复：\n改好了 a.ts。");
    expect(record.result).toContain("还有 45 分钟");
    expect(record.result).toContain("额度：Current session: 4% used");
    await waitForTask(() => expect(h.notify).toHaveBeenCalledTimes(1));
    const { steps } = await h.manager.steps(task.id);
    expect(steps).toMatchObject([
      { tool: "bash", status: "ok", input: { command: "ls" } },
      { tool: "edit_file", status: "ok", input: { path: "/work/app/a.ts" } },
    ]);
  } finally {
    await h.manager.stop();
  }
});

// Each way a turn can end is reported, with the session and the last words.
it.each([
  ["stopped", end("stopped", "会话的这一轮被打断了。"), "cancelled", ["被中止了", "被打断了", "最后的回复：\n做到一半"]],
  ["failed", end("failed", "You've hit your limit · resets 3pm"), "failed", ["出错了：You've hit your limit · resets 3pm"]],
  ["failed otherwise", end("failed", "Memory limit exceeded in build step"), "failed", ["出错了：Memory limit exceeded in build step"]],
  ["idle", end("idle", "会话现在没有在运行。"), "succeeded", ["现在没有在运行"]],
  ["refused", end("refused", "这个会话开在主人的终端里，不能往里发消息；可以只监视。"), "failed", ["没有发送", "开在主人的终端里"]],
])("reports a turn that ended %s", async (_name, ending, status, expected) => {
  const h = await harness();
  h.shell.respond = () => ({ output: lines(text("做到一半"), ending), exitCode: 0 });
  try {
    const task = await sendTo(h);
    await waitForTask(async () => expect(await h.status(task.id)).toBe(status));
    const record = (await h.manager.store.get(task.id))!;
    for (const part of expected) expect(record.result).toContain(part);
    expect(record.result).toContain(`会话「${SESSION.slice(0, 8)}」`);
    await waitForTask(() => expect(h.notify).toHaveBeenCalledTimes(1));
  } finally {
    await h.manager.stop();
  }
});

// A session continued by its ID is named with the directory the script found for it.
it("names the project the script found for a session given by its ID", async () => {
  const h = await harness();
  h.shell.respond = () => ({ output: lines({ yesimbot: "info", project: "/work/found" }, end("idle", "会话现在没有在运行。")), exitCode: 0 });
  try {
    const task = await sendTo(h);
    await waitForTask(async () => expect(await h.status(task.id)).toBe("succeeded"));
    expect((await h.manager.store.get(task.id))!.result).toContain("（/work/found）");
  } finally {
    await h.manager.stop();
  }
});

it("reports a script that ended without saying how", async () => {
  const h = await harness();
  h.shell.respond = () => ({ output: "node: bad option\n", exitCode: 9 });
  try {
    const task = await sendTo(h);
    await waitForTask(async () => expect(await h.status(task.id)).toBe("failed"));
    expect((await h.manager.store.get(task.id))!.result).toContain("退出码 9");
  } finally {
    await h.manager.stop();
  }
});

it("reports a question the session waits on with its options, then answers it with the next message and keeps watching", async () => {
  const h = await harness();
  const asked = {
    yesimbot: "ask",
    questions: [
      { question: "用哪个数据库？", options: [{ label: "SQLite" }, { label: "Postgres" }] },
      { question: "要不要迁移？", options: [] },
    ],
  };
  h.shell.respond = (args) =>
    args.message === "SQLite"
      ? { output: lines(tool("q", "AskUserQuestion", {}), text("用 SQLite 做完了。"), end("completed")), exitCode: 0 }
      : { output: lines(text("先问一下。"), asked, end("asking")), exitCode: 0 };
  try {
    const watching = await h.send.execute({ id: SESSION, cli: "claude" }, execution("w"));
    await waitForTask(async () => expect(await h.status((watching as { id: string }).id)).toBe("succeeded"));
    const report = (await h.manager.store.get((watching as { id: string }).id))!.result!;
    expect(h.shell.runs[0]).toEqual({ cmd: "run", cli: "claude", id: SESSION, skipPermissions: true });
    expect(report).toContain("在等主人回答");
    expect(report).toContain("1. 用哪个数据库？（选项：SQLite / Postgres）");
    expect(report).toContain("2. 要不要迁移？");
    await waitForTask(() => expect(h.notify).toHaveBeenCalledTimes(1));
    // The answer is a message to the same session; its task follows the turn on from there.
    const answer = await sendTo(h, { message: "SQLite" }, "a");
    await waitForTask(async () => expect(await h.status(answer.id)).toBe("succeeded"));
    expect(h.shell.runs[1]).toEqual({ cmd: "run", cli: "claude", id: SESSION, message: "SQLite", skipPermissions: true });
    expect((await h.manager.store.get(answer.id))!.result).toContain("用 SQLite 做完了。");
  } finally {
    await h.manager.stop();
  }
});

it("says a finished turn whose last words are a question is waiting for an answer", async () => {
  const h = await harness();
  h.shell.respond = () => ({ output: lines(text("要我顺手升级依赖吗？"), end("completed")), exitCode: 0 });
  try {
    const task = await sendTo(h);
    await waitForTask(async () => expect(await h.status(task.id)).toBe("succeeded"));
    expect((await h.manager.store.get(task.id))!.result).toContain("向主人提问，它在等回答");
  } finally {
    await h.manager.stop();
  }
});

it("refuses what cannot be sent, and a computer that is not there", async () => {
  const h = await harness();
  try {
    for (const input of [{ cli: "claude", project: "/work/app" }, { cli: "claude", message: "x" }, { message: "x" }, { id: SESSION }])
      expect(await h.send.execute(input, execution("x"))).toMatchObject({ ok: false, error: { code: "task_coding_target" } });
    // A watch needs only the session.
    expect(await h.send.execute({ id: SESSION, cli: "codex" }, execution("w"))).toMatchObject({ coding: { cli: "codex", session: SESSION } });
  } finally {
    await h.manager.stop();
  }
  const none = await harness(new FakeShell(), {});
  try {
    expect(await none.sessions.execute({}, execution("n"))).toMatchObject({ ok: false, error: { code: "task_coding_no_computer" } });
  } finally {
    await none.manager.stop();
  }
});

it.each(["claude", "codex"])("stops the %s turn it sent and then its job when the task is cancelled, but only the job of a watch", async (cli) => {
  const h = await harness();
  h.shell.respond = (args) =>
    args.cmd === "stop"
      ? { output: lines({ yesimbot: "result", stopped: true }), exitCode: 0 }
      : { output: lines(...(args.message ? [sending] : []), text("在做")) };
  try {
    const sent = await sendTo(h, { cli });
    await waitForTask(async () => expect((await h.manager.store.get(sent.id))?.codingJob).toBeDefined());
    const job = (await h.manager.store.get(sent.id))!.codingJob!;
    await h.manager.cancel(sent.id);
    await waitForTask(() => expect(h.shell.stopped).toEqual([job]));
    expect(h.shell.runs.at(-1)).toEqual({ cmd: "stop", cli, id: SESSION });
    expect(await h.status(sent.id)).toBe("cancelled");
    expect((await h.manager.store.get(sent.id))!.result).not.toContain("没有停下");

    const before = h.shell.runs.length;
    const watched = (await h.send.execute({ id: SESSION, cli }, execution("w"))) as { id: string };
    await waitForTask(async () => expect((await h.manager.store.get(watched.id))?.codingJob).toBeDefined());
    await h.manager.cancel(watched.id);
    await waitForTask(() => expect(h.shell.stopped).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.shell.runs).toHaveLength(before + 1);
  } finally {
    await h.manager.stop();
  }
});

// A cancelled task whose turn goes on keeps changing files: its result must not read as if it had stopped.
it.each([
  ["it still runs", { yesimbot: "result", stopped: false, reason: "still_running", detail: "进程 7 仍在运行。" }, "进程 7 仍在运行。"],
  ["the stop itself failed", { yesimbot: "result", error: "failed", detail: "boom" }, "不确定它是否还在运行"],
])("says so when the cancelled turn may not have stopped: %s", async (_name, answer, said) => {
  const h = await harness();
  h.shell.respond = (args) => (args.cmd === "stop" ? { output: lines(answer), exitCode: 1 } : { output: lines(sending, text("在做")) });
  try {
    const sent = await sendTo(h, { cli: "codex" });
    await waitForTask(async () => expect((await h.manager.store.get(sent.id))?.codingJob).toBeDefined());
    await h.manager.cancel(sent.id);
    await waitForTask(async () => expect((await h.manager.store.get(sent.id))!.result).toContain("Codex 会话可能没有停下"));
    expect((await h.manager.store.get(sent.id))!.result).toContain(said);
  } finally {
    await h.manager.stop();
  }
});

// Owner's decision: a message to a session at work waits for that turn; giving it up must not end the turn, which is someone else's.
it("leaves the session's turn alone when a message still waiting for it is cancelled", async () => {
  const h = await harness();
  h.shell.respond = () => ({ output: lines({ yesimbot: "waiting" }) });
  try {
    const sent = await sendTo(h);
    await waitForTask(async () => expect((await h.manager.steps(sent.id)).steps).toMatchObject([{ tool: "coding_wait", status: "running" }]));
    await h.manager.cancel(sent.id);
    await waitForTask(async () => expect((await h.manager.store.get(sent.id))!.result).toContain("消息还没有发出"));
    expect(h.shell.stopped).toContain((await h.manager.store.get(sent.id))!.codingJob ?? [...h.shell.jobs.keys()][0]);
    expect(h.shell.runs.map((args) => args.cmd)).toEqual(["run"]);
  } finally {
    await h.manager.stop();
  }
});

it("sends messages into one session one after another, and marks those written before the last turn ended", async () => {
  const h = await harness();
  h.shell.respond = () => ({ output: lines(sending, text("好"), end("completed")) });
  try {
    const first = await sendTo(h, { message: "一" }, "1");
    await waitForTask(async () => expect((await h.manager.store.get(first.id))?.codingJob).toBeDefined());
    const [second, third] = await Promise.all([sendTo(h, { message: "二" }, "2"), sendTo(h, { message: "三" }, "3")]);
    // Another session, and a watch of this one, do not wait.
    const other = await sendTo(h, { id: "22222222-aaaa-4bbb-8ccc-222222222222", message: "别的" }, "4");
    await waitForTask(async () => expect((await h.manager.store.get(other.id))?.codingJob).toBeDefined());
    expect([await h.status(second.id), await h.status(third.id)]).toEqual(["queued", "queued"]);
    h.shell.respond = () => ({ output: lines(sending, text("好"), end("completed")), exitCode: 0 });
    h.shell.jobs.values().next().value!.exitCode = 0;
    await waitForTask(async () => expect(await h.status(third.id)).toBe("succeeded"));
    const runs = h.shell.runs.filter((args) => args.id === SESSION);
    expect(runs.map((args) => args.message)).toEqual(["一", "二", "三"]);
    expect(runs.map((args) => args.queued)).toEqual([undefined, true, true]);
    // Written after the turn ended: it may answer what the turn asked.
    const later = await sendTo(h, { message: "四" }, "5");
    await waitForTask(async () => expect(await h.status(later.id)).toBe("succeeded"));
    expect(h.shell.runs.at(-1)).not.toHaveProperty("queued");
  } finally {
    await h.manager.stop();
  }
});

it("passes on the question that kept a waiting message from going out", async () => {
  const h = await harness();
  const asked = { yesimbot: "ask", questions: [{ question: "用哪个数据库？", options: [{ label: "SQLite" }] }] };
  h.shell.respond = () => ({ output: lines({ yesimbot: "waiting" }, asked, end("refused", "没有发出。")), exitCode: 2 });
  try {
    const task = await sendTo(h);
    await waitForTask(async () => expect(await h.status(task.id)).toBe("failed"));
    const report = (await h.manager.store.get(task.id))!.result!;
    expect(report).toContain("没有发出");
    expect(report).toContain("用哪个数据库？（选项：SQLite）");
  } finally {
    await h.manager.stop();
  }
});

it("does not take supplements for a coding task", async () => {
  const h = await harness();
  h.shell.respond = () => ({ output: lines(text("好"), end("completed")), exitCode: 0 });
  try {
    const task = await sendTo(h);
    await waitForTask(async () => expect(await h.status(task.id)).toBe("succeeded"));
    expect(await h.update.execute({ id: task.id, action: "update", instruction: "再加一句" }, execution("u"))).toMatchObject({
      ok: false,
      error: { code: "task_coding_update" },
    });
  } finally {
    await h.manager.stop();
  }
});

it("follows its job again after a restart instead of sending twice, and does not send again when the job is unknown", async () => {
  const h = await harness();
  h.shell.respond = () => ({ output: lines(text("好"), end("completed")), exitCode: undefined });
  const task = await sendTo(h);
  await waitForTask(async () => expect((await h.manager.store.get(task.id))?.codingJob).toBeDefined());
  await h.manager.stop();
  // The host went down while the job ran: the task stays running, its job still on the computer.
  h.shell.jobs.get([...h.shell.jobs.keys()][0]!)!.exitCode = 0;
  const again = h.make();
  await again.start();
  try {
    again.resumeInterrupted();
    await waitForTask(async () => expect((await again.store.get(task.id))?.status).toBe("succeeded"));
    expect(h.shell.commands).toHaveLength(1);
  } finally {
    await again.stop();
  }

  // Cut off before the job was recorded: nothing says whether the message went out.
  const lost = await harness();
  const stuck = await lost.manager.store.create({
    key: "k",
    channel: origin.channel,
    session: origin.session,
    kind: "task",
    instruction: "x",
    coding: { cli: "claude", project: "/work/app", deviceId: COMPUTER, session: SESSION, message: "m" },
  });
  await lost.manager.store.update(stuck.record.id, (row) => void (row.status = "running"));
  await lost.manager.stop();
  const restarted = lost.make();
  await restarted.start();
  try {
    restarted.resumeInterrupted();
    await waitForTask(async () => expect((await restarted.store.get(stuck.record.id))?.status).toBe("failed"));
    expect((await restarted.store.get(stuck.record.id))!.result).toContain("不知道这一轮是否已经发出");
    expect(lost.shell.commands).toHaveLength(0);
  } finally {
    await restarted.stop();
  }
});

it("keeps following a job while the computer is away, and says so in the steps", async () => {
  const back = Promise.withResolvers<void>();
  const shell = new FakeShell();
  const h = await harness(shell, { computer: COMPUTER, connected: () => back.promise });
  shell.respond = () => ({ output: lines(text("做到一半"), text("做完了"), end("completed")), exitCode: 0 });
  const read = shell.read.bind(shell);
  let reads = 0;
  shell.read = async (id, offset) => {
    // The connection drops after the first line was read.
    if (++reads === 2) throw taskError(TASK_ERRORS.task_coding_unavailable, { detail: "connection_lost" });
    return read(id, offset);
  };
  try {
    const task = await sendTo(h);
    const away = async () => (await h.manager.steps(task.id)).steps.filter((step) => step.tool === "coding_away");
    await waitForTask(async () => expect(await away()).toMatchObject([{ status: "running" }]));
    expect(await h.status(task.id)).toBe("running");
    back.resolve();
    await waitForTask(async () => expect(await h.status(task.id)).toBe("succeeded"));
    expect((await h.manager.store.get(task.id))!.result).toContain("做完了");
    expect(await away()).toMatchObject([{ status: "ok" }]);
    expect(shell.commands).toHaveLength(1);
  } finally {
    await h.manager.stop();
  }
});

it("ends the wait for a computer that is away when the task is cancelled, and fails on any other refusal", async () => {
  const shell = new FakeShell();
  const h = await harness(shell, {
    computer: COMPUTER,
    connected: (signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true })),
  });
  let code = "device_unavailable";
  shell.respond = () => ({ output: lines(text("做到一半")) });
  shell.read = async () => {
    throw taskError(TASK_ERRORS.task_coding_unavailable, { detail: code });
  };
  try {
    const waiting = await sendTo(h);
    await waitForTask(async () => expect((await h.manager.steps(waiting.id)).steps).toMatchObject([{ tool: "coding_away" }]));
    await h.update.execute({ id: waiting.id, action: "cancel" }, execution("c"));
    await waitForTask(async () => expect(await h.status(waiting.id)).toBe("cancelled"));
    code = "device_denied";
    const refused = await sendTo(h, {}, "s3");
    await waitForTask(async () => expect(await h.status(refused.id)).toBe("failed"));
  } finally {
    await h.manager.stop();
  }
});

it("builds the command that runs the script through the client's own Node", () => {
  expect(scriptCommand("linux", "s.mjs", "a.json")).toBe('ELECTRON_RUN_AS_NODE=1 "$YESIMBOT_NODE" s.mjs a.json');
  expect(scriptCommand("win32", "s.mjs", "a.json")).toBe("$env:ELECTRON_RUN_AS_NODE='1'; & $env:YESIMBOT_NODE s.mjs a.json");
});

it("reads the script's lines and the transcript's, also when a read cuts them in the middle", async () => {
  const stream = new ExecutorStream("claude", () => 0);
  const rows =
    lines(
      tool("toolu_01", "Bash", { command: "echo hi" }),
      result("toolu_01", "hi"),
      tool("toolu_02", "Write", { file_path: "/work/hello.txt", content: "hi" }),
      result("toolu_02", "File created"),
      { yesimbot: "info", cacheExpiresAt: 5, quota: "q" },
      text("中文结果"),
      end("completed"),
    ) + "warning: not an event\n";
  const bytes = Buffer.from(rows);
  const shell = {
    read: async (_job: string, offset: number): Promise<ShellJob> => {
      const to = Math.min(bytes.length, offset + 97);
      return {
        state: to >= bytes.length ? "exited" : "running",
        exitCode: 0,
        output: bytes.subarray(offset, to).toString("utf8"),
        from: offset,
        to,
        omitted: 0,
        total: bytes.length,
      };
    },
  } as unknown as ComputerShell;
  await followJob(shell, "job", stream, 1);
  expect(stream.session).toBe(SESSION);
  expect(stream.final).toBe("中文结果");
  expect(stream.ended).toEqual({ reason: "completed" });
  expect(stream.cacheExpiresAt).toBe(5);
  expect(stream.quota).toBe("q");
  expect(stream.tail).toBe("warning: not an event");
  expect(stream.steps).toMatchObject([
    { id: "toolu_01", tool: "bash", status: "ok", input: { command: "echo hi" }, output: { stdout: "hi" } },
    { id: "toolu_02", tool: "write_file", status: "ok", input: { path: "/work/hello.txt" } },
  ]);
});

it("reads Codex's events in the shape of codex exec --json", () => {
  const stream = new ExecutorStream("codex", () => 0);
  for (const line of lines(
    { type: "thread.started", thread_id: "thread-1" },
    { type: "item.completed", item: { id: "i0", type: "command_execution", command: "ls", aggregated_output: "a\n", exit_code: 0, status: "completed" } },
    { type: "item.completed", item: { id: "i1", type: "agent_message", text: "好了" } },
    end("completed"),
  ).split("\n"))
    stream.feed(line);
  expect(stream.session).toBe("thread-1");
  expect(stream.final).toBe("好了");
  expect(stream.ended).toEqual({ reason: "completed" });
  expect(stream.steps).toMatchObject([{ tool: "bash", status: "ok" }]);
});

it("reads Muse's answer of several messages, what it did meanwhile, and the files it left", () => {
  const stream = new ExecutorStream("muse", () => 0);
  for (const line of lines(
    { yesimbot: "session", cli: "muse", id: "chat-1" },
    { type: "muse.note", id: "m1", text: "我先查一下" },
    { type: "muse.approval", id: "a1", title: "发送一封邮件", done: false },
    { type: "muse.approval", id: "a1", title: "发送一封邮件", done: true },
    { type: "muse.browser", id: "b1", title: "示例网页", url: "example.com", done: true, failed: false },
    { type: "muse.reply", id: "m2", text: "先说一半" },
    { type: "muse.reply", id: "m2", text: "查到了。" },
    { type: "muse.reply", id: "m3", text: "另有一张图。" },
    { type: "muse.file", path: "/work/a.png" },
    end("completed"),
  ).split("\n"))
    stream.feed(line);
  expect(stream.session).toBe("chat-1");
  expect(stream.final).toBe("查到了。\n\n另有一张图。\n\n存在电脑上的文件：\n- /work/a.png");
  expect(stream.steps).toMatchObject([
    { id: "m1", tool: "muse_note", status: "ok", input: { description: "我先查一下" } },
    { id: "a1", tool: "muse_approval", status: "ok", input: { description: "等主人在 Muse 里批准：发送一封邮件" } },
    { id: "b1", tool: "read_webpage", status: "ok", input: { description: "示例网页" } },
  ]);
});
