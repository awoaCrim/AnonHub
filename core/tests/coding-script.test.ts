import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { afterAll, afterEach, expect, it } from "vitest";

import { CODING_SCRIPT } from "../src/tasks/coding-script.js";

// Owner's decision: Core reads and drives the owner's Claude Code and Codex sessions through one script on the computer.
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const SESSION = "11111111-aaaa-4bbb-8ccc-222222222222";
const SHORT = "abcd1234";
const COPY = "33333333-dddd-4eee-8fff-444444444444";
const COPY_SHORT = "3333cafe";
// The CLI starts in the project directory, so it has to exist.
const PROJECT = realpathSync(mkdtempSync(join(tmpdir(), "yib-coding-project-")));
afterAll(() => rm(PROJECT, { recursive: true, force: true }));

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("fs");
const state = process.env.FAKE_STATE;
const a = process.argv.slice(2);
const log = () => fs.appendFileSync(state + "/calls.log", JSON.stringify({ args: a, cwd: process.cwd() }) + "\\n");
const agents = () => (fs.existsSync(state + "/agents.json") ? JSON.parse(fs.readFileSync(state + "/agents.json", "utf8")) : []);
if (a[0] === "agents") {
  // The session writes its last line and ends while the CLI is being asked.
  const finish = fs.existsSync(state + "/finish.json") ? JSON.parse(fs.readFileSync(state + "/finish.json", "utf8")) : undefined;
  if (finish && Date.now() >= finish.at) {
    fs.appendFileSync(finish.transcript, finish.line);
    fs.rmSync(state + "/finish.json");
    fs.writeFileSync(state + "/agents.json", "[]");
  }
  process.stdout.write(JSON.stringify(agents()));
}
// A stopped background session stays listed, done and without a status.
else if (a[0] === "stop" && !process.env.FAKE_STOP_IGNORED)
  fs.writeFileSync(state + "/agents.json", JSON.stringify(agents().map(({ status, ...row }) => (row.id === a[1] ? { ...row, state: "done" } : { ...row, status }))));
else if (a[0] === "-p") process.stdout.write("You are currently using your subscription\\n\\nCurrent session: 2% used · resets 5pm\\nCurrent week (all models): 39% used\\n\\nWhat's contributing to your usage?\\n  84%  Start fresh when you switch tasks\\n");
else if (a.includes("--bg")) {
  if (process.env.FAKE_NO_BYPASS) {
    const file = process.env.HOME + "/.claude/settings.json";
    if (!fs.existsSync(file) || !JSON.parse(fs.readFileSync(file, "utf8")).skipDangerousModePermissionPrompt) {
      process.stdout.write("--bg with bypassPermissions requires accepting the disclaimer first. Run claude --dangerously-skip-permissions once interactively.\\n");
      log();
      process.exit(1);
    }
  }
  if (process.env.FAKE_UNTRUSTED) {
    const all = JSON.parse(fs.readFileSync(process.env.HOME + "/.claude.json", "utf8"));
    if (!all.projects || !all.projects[process.cwd()] || !all.projects[process.cwd()].hasTrustDialogAccepted) {
      process.stdout.write("Workspace not trusted. Run claude in " + process.cwd() + " once and accept the trust prompt\\n");
      log();
      process.exit(1);
    }
  }
  fs.writeFileSync(state + "/started", JSON.stringify(a));
  // A background session that still runs, or one resumed with options of its own, goes on in a copy.
  const resumed = a.includes("--resume") ? agents().find((row) => row.sessionId === a[a.indexOf("--resume") + 1]) : undefined;
  if (resumed && resumed.kind === "background" && (resumed.status || a.includes("--permission-mode") || a.includes("-n"))) {
    const dir = process.env.HOME + "/.claude/projects/-work-app/";
    fs.copyFileSync(dir + resumed.sessionId + ".jsonl", dir + "${COPY}.jsonl");
    fs.writeFileSync(state + "/agents.json", JSON.stringify([...agents(), { id: "${COPY_SHORT}", cwd: process.cwd(), kind: "background", sessionId: "${COPY}", status: "idle", startedAt: 2 }]));
    process.stdout.write("note: session " + resumed.id + " is already running in the background, so this started a copy as ${COPY_SHORT}.\\nbackgrounded · ${COPY_SHORT}\\n");
  } else process.stdout.write("backgrounded · ${SHORT}\\n");
}
log();
`;
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("fs");
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_STATE + "/calls.log", JSON.stringify({ args: a, cwd: process.cwd() }) + "\\n");
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", () => {
  fs.writeFileSync(process.env.FAKE_STATE + "/codex-input", input);
  if (process.env.FAKE_CODEX_LOGGED_OUT) {
    console.error("2026-12-18T07:40:41.475418Z ERROR codex_login::auth::manager: Failed to refresh token: Your access token could not be refreshed. Please log out and sign in again.");
    console.log(JSON.stringify({ type: "turn.failed", error: { message: "stream disconnected before completion" } }));
    process.exit(1);
  }
  for (const event of [
    { type: "thread.started", thread_id: "thread-1" },
    { type: "item.completed", item: { id: "i1", type: "agent_message", text: "codex 做完了" } },
    { type: "turn.completed" },
  ]) console.log(JSON.stringify(event));
});
`;

const jsonl = (...rows: object[]) => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const at = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const userLine = (text: string) => ({
  type: "user",
  timestamp: at(),
  cwd: PROJECT,
  sessionId: SESSION,
  message: { role: "user", content: [{ type: "text", text }] },
});
const assistantLine = (text: string, extra: object = {}) => ({
  type: "assistant",
  timestamp: at(),
  cwd: PROJECT,
  sessionId: SESSION,
  message: { role: "assistant", content: [{ type: "text", text }], usage: { cache_read_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 0 } } },
  ...extra,
});
const askLine = (id: string) => ({
  type: "assistant",
  timestamp: at(),
  sessionId: SESSION,
  message: {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id,
        name: "AskUserQuestion",
        input: { questions: [{ question: "用哪个数据库？", options: [{ label: "SQLite" }, { label: "Postgres" }] }] },
      },
    ],
  },
});

async function sandbox() {
  const root = await mkdtemp(join(tmpdir(), "yib-coding-"));
  dirs.push(root);
  const paths = {
    root,
    home: join(root, "home"),
    state: join(root, "state"),
    bin: join(root, "bin"),
    transcript: join(root, "home", ".claude", "projects", "-work-app", `${SESSION}.jsonl`),
    agents: join(root, "state", "agents.json"),
  };
  await mkdir(join(paths.home, ".claude", "projects", "-work-app"), { recursive: true });
  await mkdir(paths.state, { recursive: true });
  await mkdir(paths.bin, { recursive: true });
  await writeFile(join(paths.bin, "claude"), FAKE_CLAUDE);
  await writeFile(join(paths.bin, "codex"), FAKE_CODEX);
  await chmod(join(paths.bin, "claude"), 0o755);
  await chmod(join(paths.bin, "codex"), 0o755);
  await writeFile(join(root, "coding.mjs"), CODING_SCRIPT);
  /** Replaced whole: the script may be asking the fake CLI meanwhile, which must never read half a file. */
  const replaceFile = async (path: string, value: unknown) => {
    await writeFile(`${path}.tmp`, JSON.stringify(value));
    await rename(`${path}.tmp`, path);
  };
  const setAgents = (rows: object[]) => replaceFile(paths.agents, rows);
  let count = 0;
  /**
   * Runs the script; `during` plays the CLI's side while it runs, and may first wait for the script to print a line
   * holding `text` (a fixed wait raced a slow start on CI: the line was written before the script began to watch).
   */
  const script = async (args: object, during?: (printed: (text: string) => Promise<void>) => Promise<void> | void, env: Record<string, string> = {}) => {
    await rm(join(paths.state, "calls.log"), { force: true });
    const file = join(root, `args-${count++}.json`);
    await writeFile(file, JSON.stringify({ pollMs: 30, settleMs: 250, askSettleMs: 250, startGraceMs: 4000, ...args }));
    const child = spawn(process.execPath, [join(root, "coding.mjs"), file], {
      env: {
        ...process.env,
        HOME: paths.home,
        USERPROFILE: paths.home,
        PATH: `${paths.bin}${delimiter}${process.env.PATH}`,
        FAKE_STATE: paths.state,
        CLAUDE_CONFIG_DIR: "",
        CODEX_HOME: "",
        ...env,
      },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const closed = new Promise<void>((resolve) => child.on("close", () => resolve()));
    const printed = async (text: string) => {
      for (let i = 0; i < 500 && !output.includes(text); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(output).toContain(text);
      // What the script does right after printing (taking the transcript's size) is done by now.
      await new Promise((resolve) => setTimeout(resolve, 100));
    };
    if (during) await during(printed);
    await closed;
    if (stderr) throw new Error(stderr);
    // What the CLI logs besides its events is passed on as it is; ExecutorStream keeps it as the tail.
    return output
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  const waitFor = async (file: string) => {
    for (let i = 0; i < 200 && !existsSync(file); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(file)).toBe(true);
  };
  const calls = () =>
    existsSync(join(paths.state, "calls.log"))
      ? readFileSync(join(paths.state, "calls.log"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { args: string[]; cwd: string })
      : [];
  return { ...paths, replaceFile, setAgents, script, waitFor, calls };
}

const lastOf = (lines: Record<string, unknown>[]) => lines.at(-1) as Record<string, unknown>;
const endOf = (lines: Record<string, unknown>[]) => lines.find((line) => line.yesimbot === "end") as { reason: string; detail?: string };

it("lists sessions of both CLIs with title, state, cache expiry and quota", async () => {
  const box = await sandbox();
  await writeFile(
    box.transcript,
    jsonl({ type: "custom-title", customTitle: "修登录页", sessionId: SESSION }, userLine("fix login"), assistantLine("ok", { promptCacheRequested: "1h" })),
  );
  await box.setAgents([{ pid: 5, cwd: PROJECT, kind: "interactive", sessionId: SESSION, name: "term", status: "idle", startedAt: 1 }]);
  const codexDir = join(box.home, ".codex", "sessions", "2026", "12", "15");
  await mkdir(codexDir, { recursive: true });
  await writeFile(
    join(codexDir, "rollout-2026-12-15T10-00-00-thread-9.jsonl"),
    jsonl(
      { type: "session_meta", timestamp: at(), payload: { id: "thread-9", cwd: "/work/other" } },
      {
        type: "event_msg",
        timestamp: at(),
        payload: { type: "item_completed", item: { type: "UserMessage", id: "u", content: [{ type: "text", text: "写个脚本" }] } },
      },
      { type: "event_msg", timestamp: at(), payload: { type: "token_count", rate_limits: null } },
    ),
  );

  const [result] = await box.script({ cmd: "list" });
  const sessions = (result as { sessions: Record<string, unknown>[] }).sessions;
  const claude = sessions.find((row) => row.cli === "claude")!;
  expect(claude).toMatchObject({ id: SESSION, name: "term", project: PROJECT, state: "terminal" });
  expect(claude.cacheExpiresAt as number).toBeGreaterThan(Date.now() + 3_000_000);
  expect(sessions.find((row) => row.cli === "codex")).toMatchObject({ id: "thread-9", name: "写个脚本", project: "/work/other", state: "closed" });
  // Only how much is used and when it resets, not the advice after it.
  expect((result as { quota: Record<string, unknown> }).quota).toEqual({
    claude: "Current session: 2% used · resets 5pm\nCurrent week (all models): 39% used",
    codex: null,
  });

  // Without a live agent the transcript's own title says what it is; a project filter narrows the list.
  await box.setAgents([]);
  const [again] = await box.script({ cmd: "list", cli: "claude", project: PROJECT });
  expect((again as { sessions: Record<string, unknown>[] }).sessions[0]).toMatchObject({ name: "修登录页", state: "closed" });
  const [none] = await box.script({ cmd: "list", cli: "claude", project: "/elsewhere" });
  expect((none as { sessions: unknown[] }).sessions).toEqual([]);
});

it("reads the latest messages and pages back from the end", async () => {
  const box = await sandbox();
  await writeFile(
    box.transcript,
    jsonl(
      userLine("one"),
      assistantLine("two"),
      userLine("three"),
      { ...assistantLine("four"), message: { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } }] } },
      assistantLine("five"),
    ),
  );
  const [latest] = await box.script({ cmd: "read", cli: "claude", id: SESSION, limit: 2 });
  expect((latest as { messages: { role: string; text: string }[] }).messages.map((m) => m.text)).toEqual(['Bash {"command":"ls"}', "five"]);
  expect(latest).toMatchObject({ total: 5, older: 3 });
  const [earlier] = await box.script({ cmd: "read", cli: "claude", id: SESSION, limit: 2, before: 2 });
  expect((earlier as { messages: { text: string }[] }).messages.map((m) => m.text)).toEqual(["two", "three"]);
  const [missing] = await box.script({ cmd: "read", cli: "claude", id: "nope" });
  expect(missing).toMatchObject({ error: "not_found" });
});

it("reads a long message whole, and refuses a transcript with a damaged line instead of skipping it", async () => {
  const box = await sandbox();
  const long = "长".repeat(5000);
  await writeFile(box.transcript, jsonl(userLine("one"), assistantLine(long)));
  const [whole] = await box.script({ cmd: "read", cli: "claude", id: SESSION });
  expect((whole as { messages: { text: string }[] }).messages.at(-1)!.text).toBe(long);
  await writeFile(box.transcript, `${jsonl(userLine("one"))}{"type":"assi\n${jsonl(assistantLine("two"))}`);
  await expect(box.script({ cmd: "read", cli: "claude", id: SESSION })).rejects.toThrow("不是 JSON");
  // The last line may be one the session is still writing.
  await writeFile(box.transcript, `${jsonl(userLine("one"))}{"type":"assi`);
  const [partial] = await box.script({ cmd: "read", cli: "claude", id: SESSION });
  expect(partial).toMatchObject({ total: 1 });
});

it("stops an idle background worker, resumes the same session with full permission and reports the finished turn", async () => {
  const box = await sandbox();
  await writeFile(box.transcript, jsonl(userLine("start"), assistantLine("first")));
  await box.setAgents([{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, name: "job", status: "idle", startedAt: 1 }]);
  const lines = await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT, message: "继续" }, async () => {
    await box.waitFor(join(box.state, "started"));
    appendFileSync(box.transcript, jsonl(userLine("继续"), assistantLine("做完了")));
    await box.setAgents([{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, name: "job", status: "idle", startedAt: 1 }]);
  });
  const calls = box.calls().map((call) => call.args);
  expect(calls.findIndex((args) => args[0] === "stop" && args[1] === SHORT)).toBeLessThan(calls.findIndex((args) => args.includes("--bg")));
  // The session keeps the options it was started with: passing any again would start a copy of it.
  const start = calls.find((args) => args.includes("--bg"))!;
  expect(start).toEqual(["--bg", "--resume", SESSION, "继续"]);
  expect(box.calls().find((call) => call.args.includes("--bg"))!.cwd).toBe(PROJECT);
  expect(lines.filter((line) => line.type === "assistant")).toHaveLength(1);
  expect(endOf(lines)).toEqual({ yesimbot: "end", reason: "completed" });
  expect(lines.find((line) => line.yesimbot === "info" && "project" in line)).toMatchObject({ project: PROJECT });
  expect(lines.find((line) => line.yesimbot === "info" && "quota" in line)).toMatchObject({
    quota: expect.stringContaining("39% used"),
    cacheExpiresAt: expect.any(Number),
  });
  // A background start reads the bypass acceptance from the user settings only, so none is passed with it.
  expect(start).not.toContain("--settings");
});

it("follows the copy Claude starts when the resumed session still runs, without its copied history", async () => {
  const box = await sandbox();
  await writeFile(box.transcript, jsonl({ ...userLine("start"), uuid: "u1" }, { ...assistantLine("first"), uuid: "a1" }));
  await box.setAgents([{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, name: "job", status: "idle", state: "done", startedAt: 1 }]);
  const copy = join(box.home, ".claude", "projects", "-work-app", `${COPY}.jsonl`);
  const lines = await box.script(
    { cmd: "run", cli: "claude", id: SESSION, project: PROJECT, message: "继续" },
    async (printed) => {
      await printed(COPY);
      appendFileSync(copy, jsonl({ ...userLine("继续"), uuid: "u2" }, { ...assistantLine("在副本里做完了"), uuid: "a2" }));
    },
    { FAKE_STOP_IGNORED: "1" },
  );
  expect(lines.find((line) => line.yesimbot === "session")).toEqual({ yesimbot: "session", cli: "claude", id: COPY });
  expect(lines.filter((line) => line.type === "assistant").map((line) => (line as { uuid: string }).uuid)).toEqual(["a2"]);
  expect(endOf(lines)).toEqual({ yesimbot: "end", reason: "completed" });
});

it("refuses a session open in a terminal or busy, and still lets it be watched", async () => {
  const box = await sandbox();
  await writeFile(box.transcript, jsonl(userLine("a"), assistantLine("b")));
  await box.setAgents([{ pid: 5, cwd: PROJECT, kind: "interactive", sessionId: SESSION, status: "idle", startedAt: 1 }]);
  expect(endOf(await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT, message: "hi" }))).toMatchObject({ reason: "refused" });
  await box.setAgents([{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, status: "busy", startedAt: 1 }]);
  const refused = endOf(await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT, message: "hi" }));
  expect(refused).toMatchObject({ reason: "refused", detail: expect.stringContaining("正在运行") });
  expect(box.calls().some((call) => call.args.includes("--bg") || call.args[0] === "stop")).toBe(false);

  // Watching the busy one follows its turn to the end.
  const watched = await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT }, async (printed) => {
    // The project line comes just before the script takes the transcript's size to watch from.
    await printed('"project"');
    appendFileSync(box.transcript, jsonl(assistantLine("watched result")));
    await box.setAgents([{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, status: "idle", startedAt: 1 }]);
  });
  expect(watched.some((line) => line.type === "assistant")).toBe(true);
  expect(endOf(watched)).toMatchObject({ reason: "completed" });
});

it("does not miss a result written while it asks whether the session still runs", async () => {
  const box = await sandbox();
  await writeFile(box.transcript, jsonl(userLine("a")));
  await box.setAgents([{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, status: "busy", startedAt: 1 }]);
  const watched = await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT }, async (printed) => {
    await printed('"project"');
    // After the session has been quiet for longer than the script waits for more.
    await box.replaceFile(join(box.state, "finish.json"), { at: Date.now() + 600, transcript: box.transcript, line: jsonl(assistantLine("最后的结果")) });
  });
  expect(JSON.stringify(watched)).toContain("最后的结果");
  expect(endOf(watched)).toMatchObject({ reason: "completed" });
});

it("tells at once that a watched session is not running", async () => {
  const box = await sandbox();
  await writeFile(box.transcript, jsonl(userLine("a"), assistantLine("b")));
  await box.setAgents([{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, status: "idle", startedAt: 1 }]);
  const lines = await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT });
  expect(endOf(lines)).toMatchObject({ reason: "idle" });
});

it("reports a turn the owner interrupted, and a turn that hit the quota", async () => {
  const box = await sandbox();
  await writeFile(box.transcript, jsonl(userLine("a"), assistantLine("b")));
  const busy = [{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, status: "busy", startedAt: 1 }];
  await box.setAgents(busy);
  const stopped = await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT }, async (printed) => {
    await printed('"project"');
    appendFileSync(box.transcript, jsonl(userLine("[Request interrupted by user]")));
    await box.setAgents([]);
  });
  expect(endOf(stopped)).toMatchObject({ reason: "stopped", detail: expect.stringContaining("打断") });

  await box.setAgents(busy);
  const failed = await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT }, async (printed) => {
    await printed('"project"');
    appendFileSync(box.transcript, jsonl(assistantLine("You've hit your limit · resets 3pm", { isApiErrorMessage: true })));
    await box.setAgents([]);
  });
  expect(endOf(failed)).toMatchObject({ reason: "failed", detail: expect.stringContaining("hit your limit") });

  // The worker is gone and the turn was never finished.
  await box.setAgents(busy);
  const lost = await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT }, async (printed) => {
    await printed('"project"');
    appendFileSync(
      box.transcript,
      jsonl({ ...assistantLine(""), message: { role: "assistant", content: [{ type: "tool_use", id: "x", name: "Bash", input: { command: "sleep 99" } }] } }),
    );
    await box.setAgents([]);
  });
  expect(endOf(lost)).toMatchObject({ reason: "stopped", detail: expect.stringContaining("进程已经不在") });
});

it("reports a question the session waits on, and answers it by stopping the worker and resuming with the answer", async () => {
  const box = await sandbox();
  await writeFile(box.transcript, jsonl(userLine("pick a db")));
  const busy = [{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, status: "busy", startedAt: 1 }];
  await box.setAgents(busy);
  // Detect and report: the call has no result yet, so the session waits.
  const asked = await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT }, async (printed) => {
    await printed('"project"');
    appendFileSync(box.transcript, jsonl(askLine("toolu_q")));
  });
  const ask = asked.find((line) => line.yesimbot === "ask") as { questions: { question: string; options: { label: string }[] }[] };
  expect(ask.questions[0]).toMatchObject({ question: "用哪个数据库？", options: [{ label: "SQLite" }, { label: "Postgres" }] });
  expect(endOf(asked)).toMatchObject({ reason: "asking" });

  // Answer: the worker (still waiting) is stopped, then the session resumes with the answer worded as one.
  await box.setAgents([{ ...busy[0], status: "idle" }]);
  const answered = await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT, message: "SQLite" }, async () => {
    await box.waitFor(join(box.state, "started"));
    appendFileSync(box.transcript, jsonl(userLine("answer"), assistantLine("用 SQLite 做完了")));
    await box.setAgents([{ ...busy[0], status: "idle" }]);
  });
  const start = JSON.parse(await readFile(join(box.state, "started"), "utf8")) as string[];
  expect(start.at(-1)).toContain("AskUserQuestion");
  expect(start.at(-1)).toContain("SQLite");
  expect(box.calls().findIndex((call) => call.args[0] === "stop")).toBeGreaterThan(-1);
  expect(endOf(answered)).toMatchObject({ reason: "completed" });
});

it("reports a background session's question kept in its job, and answers it by stopping and resuming", async () => {
  const box = await sandbox();
  await writeFile(box.transcript, jsonl(userLine("pick a db")));
  const waiting = {
    id: SHORT,
    cwd: PROJECT,
    kind: "background",
    sessionId: SESSION,
    status: "waiting",
    waitingFor: "input needed",
    state: "blocked",
    startedAt: 1,
  };
  await box.setAgents([waiting]);
  await mkdir(join(box.home, ".claude", "jobs", SHORT), { recursive: true });
  await writeFile(
    join(box.home, ".claude", "jobs", SHORT, "state.json"),
    JSON.stringify({
      tempo: "blocked",
      needs: "answer: 用哪个数据库？",
      block: { questions: [{ question: "用哪个数据库？", options: [{ label: "SQLite" }, { label: "Postgres" }] }] },
    }),
  );
  const watched = await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT });
  expect(watched.find((line) => line.yesimbot === "ask")).toMatchObject({
    questions: [{ question: "用哪个数据库？", options: [{ label: "SQLite" }, { label: "Postgres" }] }],
  });
  expect(endOf(watched)).toMatchObject({ reason: "asking" });
  const [listed] = await box.script({ cmd: "list", cli: "claude" });
  expect((listed as { sessions: Record<string, unknown>[] }).sessions[0]).toMatchObject({ state: "asking" });

  const answered = await box.script({ cmd: "run", cli: "claude", id: SESSION, project: PROJECT, message: "SQLite" }, async () => {
    await box.waitFor(join(box.state, "started"));
    appendFileSync(box.transcript, jsonl(userLine("answer"), assistantLine("用 SQLite 做完了")));
  });
  const calls = box.calls().map((call) => call.args);
  expect(calls.findIndex((args) => args[0] === "stop")).toBeLessThan(calls.findIndex((args) => args.includes("--bg")));
  const start = JSON.parse(await readFile(join(box.state, "started"), "utf8")) as string[];
  expect(start).toEqual(["--bg", "--resume", SESSION, expect.stringContaining("AskUserQuestion")]);
  expect(endOf(answered)).toMatchObject({ reason: "completed" });
});

it("starts a new session in an untrusted directory after marking it trusted", async () => {
  const box = await sandbox();
  await box.setAgents([]);
  await writeFile(join(box.home, ".claude.json"), JSON.stringify({ numStartups: 3, projects: { "/work/other": { allowedTools: [] } } }));
  const lines = await box.script(
    { cmd: "run", cli: "claude", project: PROJECT, name: "新会话", message: "做点事" },
    async () => {
      await box.waitFor(join(box.state, "started"));
      await box.setAgents([{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, name: "新会话", status: "busy", startedAt: 1 }]);
      await writeFile(box.transcript, jsonl(userLine("做点事")));
      await new Promise((resolve) => setTimeout(resolve, 100));
      appendFileSync(box.transcript, jsonl(assistantLine("好了")));
      await box.setAgents([{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, name: "新会话", status: "idle", startedAt: 1 }]);
    },
    { FAKE_UNTRUSTED: "1" },
  );
  const settings = JSON.parse(await readFile(join(box.home, ".claude.json"), "utf8"));
  expect(settings.numStartups).toBe(3);
  expect(settings.projects[PROJECT].hasTrustDialogAccepted).toBe(true);
  expect(settings.projects["/work/other"]).toEqual({ allowedTools: [] });
  expect(box.calls().filter((call) => call.args.includes("--bg"))).toHaveLength(2);
  expect(lines.find((line) => line.yesimbot === "session")).toMatchObject({ cli: "claude", id: SESSION });
  expect(endOf(lines)).toMatchObject({ reason: "completed" });
});

it("accepts the bypass-mode disclaimer in the user settings and trusts the directory before a first start", async () => {
  const box = await sandbox();
  await box.setAgents([]);
  await writeFile(join(box.home, ".claude.json"), JSON.stringify({ projects: {} }));
  await writeFile(join(box.home, ".claude", "settings.json"), JSON.stringify({ model: "opus", permissions: { allow: ["Bash(ls)"] } }));
  const lines = await box.script(
    { cmd: "run", cli: "claude", project: PROJECT, name: "新会话", message: "做点事" },
    async () => {
      await box.waitFor(join(box.state, "started"));
      await box.setAgents([{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, name: "新会话", status: "busy", startedAt: 1 }]);
      await writeFile(box.transcript, jsonl(userLine("做点事")));
      await new Promise((resolve) => setTimeout(resolve, 100));
      appendFileSync(box.transcript, jsonl(assistantLine("好了")));
      await box.setAgents([{ id: SHORT, cwd: PROJECT, kind: "background", sessionId: SESSION, name: "新会话", status: "idle", startedAt: 1 }]);
    },
    { FAKE_NO_BYPASS: "1", FAKE_UNTRUSTED: "1" },
  );
  expect(JSON.parse(await readFile(join(box.home, ".claude", "settings.json"), "utf8"))).toEqual({
    model: "opus",
    permissions: { allow: ["Bash(ls)"] },
    skipDangerousModePermissionPrompt: true,
  });
  expect(JSON.parse(await readFile(join(box.home, ".claude.json"), "utf8")).projects[PROJECT].hasTrustDialogAccepted).toBe(true);
  const starts = box.calls().filter((call) => call.args.includes("--bg"));
  expect(starts).toHaveLength(3);
  expect(starts.every((call) => !call.args.includes("--settings"))).toBe(true);
  expect(endOf(lines)).toMatchObject({ reason: "completed" });
});

it("reports why a Codex turn failed with what the CLI logged as an error", async () => {
  const box = await sandbox();
  const lines = await box.script({ cmd: "run", cli: "codex", project: PROJECT, message: "改一下" }, undefined, { FAKE_CODEX_LOGGED_OUT: "1" });
  expect(endOf(lines)).toEqual({
    yesimbot: "end",
    reason: "failed",
    detail:
      "stream disconnected before completion\ncodex_login::auth::manager: Failed to refresh token: Your access token could not be refreshed. Please log out and sign in again.",
  });
});

it("sends to Codex with no sandbox, forwards its events and ends when the turn completes", async () => {
  const box = await sandbox();
  const lines = await box.script({ cmd: "run", cli: "codex", project: PROJECT, message: "改一下" });
  expect(box.calls()[0]!.args).toEqual(["exec", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "-"]);
  expect(readFileSync(join(box.state, "codex-input"), "utf8")).toBe("改一下");
  expect(lines.find((line) => line.type === "item.completed")).toBeTruthy();
  expect(endOf(lines)).toMatchObject({ reason: "completed" });
  const resumed = await box.script({ cmd: "run", cli: "codex", id: "thread-1", project: PROJECT, message: "接着" });
  expect(endOf(resumed)).toMatchObject({ reason: "refused" });
});

it("watches a Codex turn through its rollout until it completes", async () => {
  const box = await sandbox();
  const dir = join(box.home, ".codex", "sessions", "2026", "12", "15");
  await mkdir(dir, { recursive: true });
  const rollout = join(dir, "rollout-2026-12-15T10-00-00-thread-7.jsonl");
  const started = jsonl(
    { type: "session_meta", timestamp: at(), payload: { id: "thread-7", cwd: PROJECT } },
    { type: "event_msg", timestamp: at(), payload: { type: "task_started" } },
  );
  await writeFile(rollout, started);
  const lines = await box.script({ cmd: "run", cli: "codex", id: "thread-7", project: PROJECT }, async (printed) => {
    await printed('"project"');
    appendFileSync(
      rollout,
      jsonl(
        {
          type: "event_msg",
          timestamp: at(),
          payload: { type: "item_completed", item: { type: "AgentMessage", id: "m", content: [{ type: "Text", text: "结果" }] } },
        },
        { type: "event_msg", timestamp: at(), payload: { type: "task_complete" } },
      ),
    );
  });
  expect(lines.find((line) => line.type === "item.completed")).toMatchObject({ item: { type: "agent_message", text: "结果" } });
  expect(endOf(lines)).toMatchObject({ reason: "completed" });
  // A rollout whose turn ended is not running.
  expect(endOf(await box.script({ cmd: "run", cli: "codex", id: "thread-7", project: PROJECT }))).toMatchObject({ reason: "idle" });
  expect(lastOf(lines)).toMatchObject({ yesimbot: "end" });
});
