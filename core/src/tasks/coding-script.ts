/**
 * The Node script Core runs on the owner's computer (`node coding.mjs <args.json>`, through the client's own Node,
 * `$YESIMBOT_NODE`) to read and drive Claude Code and Codex sessions there. It is kept as source text because it runs
 * on another machine; the tests write it out and run it with the local Node against a fake home directory.
 *
 * It takes one JSON file of arguments (removed once read) with `cmd`: `list`, `read`, `stop` or `run`, and prints JSON
 * lines. `list`, `read` and `stop` end with one `{"yesimbot":"result",...}` line. `run` sends a message into a session
 * (or only watches its turn), forwards the CLI's own event lines for `ExecutorStream`, and ends with
 * `{"yesimbot":"end","reason":"completed|stopped|failed|asking|idle|refused",...}`; `{"yesimbot":"info",...}` lines carry
 * the prompt cache expiry and the quota; `{"yesimbot":"ask",...}` lists the questions a session waits on.
 *
 * Only Node built-ins are used, and no backtick or dollar-brace appears inside the text below.
 */
export const CODING_SCRIPT = String.raw`
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

delete process.env.ELECTRON_RUN_AS_NODE;
const args = JSON.parse(readFileSync(process.argv[2], "utf8"));
try { unlinkSync(process.argv[2]); } catch (error) { if (error.code !== "ENOENT") throw error; }

const HOME = homedir();
const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || join(HOME, ".claude");
const CLAUDE_JSON = process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : join(HOME, ".claude.json");
const CODEX_DIR = process.env.CODEX_HOME || join(HOME, ".codex");
const POLL_MS = args.pollMs || 1500;
const SETTLE_MS = args.settleMs || 4000;
const START_GRACE_MS = args.startGraceMs || 30000;
const ASK_SETTLE_MS = args.askSettleMs || 2500;
const TAIL_BYTES = 512 * 1024;
const HEAD_BYTES = 64 * 1024;

const out = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clip = (text, n) => (text.length > n ? text.slice(0, n) + "…" : text);
const oneLine = (text) => String(text || "").replace(/\s+/g, " ").trim();

function run(command, argv, options) {
  const first = spawnSync(command, argv, { encoding: "utf8", timeout: 60000, ...options });
  if (first.error && first.error.code === "ENOENT" && process.platform === "win32")
    return spawnSync([command, ...argv.map((a) => '"' + String(a).replace(/"/g, '\\"') + '"')].join(" "), { encoding: "utf8", timeout: 60000, shell: true, ...options });
  return first;
}

function readRange(file, start, end) {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, end - start));
    const n = readSync(fd, buffer, 0, buffer.length, start);
    return buffer.subarray(0, n);
  } finally { closeSync(fd); }
}
// Only the last line may be unfinished (the session is writing it); any other line that is no JSON is a damaged transcript.
function parseLines(text) {
  const rows = [];
  const lines = text.split("\n").filter((line) => line.trim());
  lines.forEach((line, index) => {
    try { rows.push(JSON.parse(line)); } catch (error) { if (index < lines.length - 1) throw new Error("会话记录的一行不是 JSON：" + error.message); }
  });
  return rows;
}
// The first and the last lines of a possibly huge transcript; a line cut at either edge is dropped.
function sample(file) {
  const size = statSync(file).size;
  if (size <= HEAD_BYTES + TAIL_BYTES) return { size, head: parseLines(readFileSync(file, "utf8")), tail: [] };
  const head = readRange(file, 0, HEAD_BYTES).toString("utf8");
  const tail = readRange(file, size - TAIL_BYTES, size).toString("utf8");
  return { size, head: parseLines(head.slice(0, head.lastIndexOf("\n"))), tail: parseLines(tail.slice(tail.indexOf("\n") + 1)) };
}
function walk(dir, match, depth = 4) {
  const found = [];
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch (error) { if (error.code === "ENOENT") return found; throw error; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (depth > 0) found.push(...walk(path, match, depth - 1)); }
    else if (match(entry.name)) found.push(path);
  }
  return found;
}
function atomicJson(file, value) {
  const temporary = file + "." + process.pid + ".tmp";
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n");
  renameSync(temporary, file);
}

// ---------------------------------------------------------------- Claude Code
function claudeAgents() {
  const result = run("claude", ["agents", "--json", "--all"]);
  if (result.error) { if (result.error.code === "ENOENT") return []; throw result.error; }
  if (result.status !== 0) throw new Error("claude agents 失败：" + oneLine(result.stderr || result.stdout));
  const rows = JSON.parse(result.stdout || "[]");
  if (!Array.isArray(rows)) throw new Error("claude agents 输出的不是列表");
  return rows;
}
function claudeFile(sessionId) {
  return walk(join(CLAUDE_DIR, "projects"), (name) => name === sessionId + ".jsonl", 1)[0];
}
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part && part.type === "text").map((part) => part.text || "").join("\n");
}
function claudeTitle(rows, agent) {
  if (agent && agent.name) return agent.name;
  let custom, ai, first;
  for (const row of rows) {
    if (row.type === "custom-title" && row.customTitle) custom = row.customTitle;
    else if (row.type === "agent-name" && row.agentName) custom = custom || row.agentName;
    else if (row.type === "ai-title" && row.aiTitle) ai = row.aiTitle;
    else if (!first && row.type === "user" && row.message) {
      const text = textOf(row.message.content).trim();
      if (text && !text.startsWith("<")) first = text;
    }
  }
  return clip(oneLine(custom || ai || first || ""), 80);
}
// The prompt cache's end: the newest assistant line with usage, plus its lifetime (an hour only when it was asked for).
function claudeCache(rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const usage = row.type === "assistant" && row.message && row.message.usage;
    if (!usage) continue;
    if (!(usage.cache_creation_input_tokens || usage.cache_read_input_tokens)) return null;
    const hour = (usage.cache_creation && usage.cache_creation.ephemeral_1h_input_tokens > 0) || row.promptCacheRequested === "1h";
    const at = Date.parse(row.timestamp);
    return Number.isFinite(at) ? at + (hour ? 3600 : 300) * 1000 : null;
  }
  return null;
}
// The questions an AskUserQuestion call still waits on: tool_use lines without a tool_result after them.
function openQuestions(rows) {
  const open = new Map();
  for (const row of rows) {
    const content = row.message && Array.isArray(row.message.content) ? row.message.content : [];
    for (const part of content) {
      if (row.type === "assistant" && part.type === "tool_use" && part.name === "AskUserQuestion") open.set(part.id, part.input || {});
      if (row.type === "user" && part.type === "tool_result") open.delete(part.tool_use_id);
    }
  }
  return [...open.values()].flatMap((input) => (Array.isArray(input.questions) ? input.questions : []));
}
function claudeUsage() {
  const result = run("claude", ["-p", "/usage", "--no-session-persistence"]);
  const text = String(result.stdout || "").trim();
  // Only how much is used and when it resets; what follows ("What's contributing…") is advice on spending less.
  const used = text.split("\n").filter((line) => /\d+% used/.test(line));
  return used.length ? used.join("\n") : text ? clip(text, 600) : null;
}
// A background session asks in its job, not in its transcript: Claude Code keeps what it waits on in the job's state.
function claudeWaiting(agent) {
  if (!agent || agent.kind !== "background" || agent.status !== "waiting") return [];
  let job = {};
  try { job = JSON.parse(readFileSync(join(CLAUDE_DIR, "jobs", agent.id, "state.json"), "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const questions = job.block && Array.isArray(job.block.questions) ? job.block.questions : [];
  return questions.length ? questions : [{ question: String(job.needs || agent.waitingFor || "它在等主人回答。"), options: [] }];
}
function claudeState(agent) {
  if (!agent) return "closed";
  if (agent.kind === "interactive") return agent.status === "busy" ? "running" : "terminal";
  if (agent.status === "waiting") return "asking";
  if (agent.status === "busy" && agent.state !== "done") return "running";
  // A background session whose process still lives has a status, even after its turn is done; a stopped one has none.
  return agent.status ? "idle" : "closed";
}
function trust(project) {
  let all = {};
  try { all = JSON.parse(readFileSync(CLAUDE_JSON, "utf8")); } catch (error) { if (error.code !== "ENOENT") throw error; }
  all.projects = all.projects || {};
  all.projects[project] = { ...(all.projects[project] || {}), hasTrustDialogAccepted: true };
  atomicJson(CLAUDE_JSON, all);
}
// What accepting the bypass-mode disclaimer once interactively keeps. A background start reads it from the user
// settings only, not from --settings. Settings that cannot be read are left alone and the start fails as it is.
function acceptBypass() {
  const file = join(CLAUDE_DIR, "settings.json");
  let settings = {};
  try { settings = JSON.parse(readFileSync(file, "utf8")); } catch (error) { if (error.code !== "ENOENT") return; }
  mkdirSync(CLAUDE_DIR, { recursive: true });
  atomicJson(file, { ...settings, skipDangerousModePermissionPrompt: true });
}
function claudeStart(a, message) {
  // A background session keeps the options it was started with; any passed again would start a copy of it instead.
  const argv = ["--bg"];
  if (!a.saved) argv.push("--permission-mode", "bypassPermissions");
  if (a.id) argv.push("--resume", a.id);
  if (a.name && !a.saved) argv.push("-n", a.name);
  argv.push(message.startsWith("-") ? " " + message : message);
  let result = run("claude", argv, { cwd: a.project });
  // A computer where Claude Code was never run this way asks once for each of these; both are answered, then it starts.
  for (let i = 0; i < 2; i++) {
    const said = String(result.stdout) + String(result.stderr);
    if (/accepting the disclaimer/i.test(said)) acceptBypass();
    else if (/not trusted/i.test(said)) trust(a.project);
    else break;
    result = run("claude", argv, { cwd: a.project });
  }
  return result;
}

// ---------------------------------------------------------------- Codex
function codexFiles() {
  return walk(join(CODEX_DIR, "sessions"), (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"), 4);
}
function codexFile(id) {
  return codexFiles().find((file) => file.endsWith(id + ".jsonl"));
}
function codexMeta(rows) {
  const meta = rows.find((row) => row.type === "session_meta");
  const payload = (meta && meta.payload) || {};
  return { id: payload.id || payload.session_id, cwd: payload.cwd };
}
function codexItems(rows) {
  return rows.filter((row) => row.type === "event_msg" && row.payload && row.payload.type === "item_completed" && row.payload.item).map((row) => ({ at: row.timestamp, item: row.payload.item }));
}
const codexText = (item) => (Array.isArray(item.content) ? item.content.map((part) => part.text || "").join("\n") : "");
function codexOpen(rows) {
  let open = false;
  for (const row of rows) {
    const type = row.type === "event_msg" && row.payload && row.payload.type;
    if (type === "task_started") open = true;
    if (type === "task_complete" || type === "turn_aborted") open = false;
  }
  return open;
}
function codexQuota(rows) {
  for (let i = rows.length - 1; i >= 0; i--) {
    const payload = rows[i].type === "event_msg" && rows[i].payload;
    const limits = payload && payload.type === "token_count" && payload.rate_limits;
    if (!limits || (!limits.primary && !limits.secondary)) continue;
    return [limits.primary, limits.secondary].filter(Boolean).map((w) => Math.round((w.window_minutes || 0) / 60) + " 小时窗口已用 " + w.used_percent + "%").join("；");
  }
  return null;
}
// A rollout's lines as the events of "codex exec --json", which ExecutorStream reads.
function codexEvent(row) {
  const payload = row.payload || {};
  if (row.type !== "event_msg") return null;
  if (payload.type === "task_started") return { type: "turn.started" };
  if (payload.type === "task_complete") return { type: "turn.completed" };
  if (payload.type === "turn_aborted") return { type: "turn.aborted" };
  if (payload.type !== "item_completed" || !payload.item) return null;
  const item = payload.item;
  if (item.type === "AgentMessage") return { type: "item.completed", item: { id: item.id, type: "agent_message", text: codexText(item) } };
  if (item.type === "CommandExecution") {
    const command = Array.isArray(item.command) ? item.command[item.command.length - 1] : item.command;
    return { type: "item.completed", item: { id: item.id, type: "command_execution", command, aggregated_output: item.aggregated_output, exit_code: item.exit_code, status: item.status } };
  }
  if (item.type === "FileChange") {
    const changes = Object.keys(item.changes || {}).map((path) => ({ path, kind: item.changes[path].type }));
    return { type: "item.completed", item: { id: item.id, type: "file_change", changes, status: "completed" } };
  }
  return null;
}

// ---------------------------------------------------------------- list
function cmdList() {
  const cap = args.limit || 30;
  const sessions = [];
  const agents = new Map(claudeAgents().map((agent) => [agent.sessionId, agent]));
  if (!args.cli || args.cli === "claude") {
    const files = walk(join(CLAUDE_DIR, "projects"), (name) => name.endsWith(".jsonl"), 1).map((file) => ({ file, at: statSync(file).mtimeMs })).sort((x, y) => y.at - x.at);
    for (const { file, at } of files) {
      if (sessions.filter((s) => s.cli === "claude").length >= cap) break;
      const id = basename(file, ".jsonl");
      const { head, tail } = sample(file);
      const rows = [...head, ...tail];
      const cwd = (rows.find((row) => row.cwd) || {}).cwd;
      const agent = agents.get(id);
      const project = (agent && agent.cwd) || cwd;
      if (!project || (args.project && project !== args.project)) continue;
      const expires = claudeCache(tail.length ? tail : head);
      sessions.push({ cli: "claude", id, short: agent && agent.id, name: claudeTitle(rows, agent), project, state: claudeState(agent), lastActivity: at, ...(expires && expires > Date.now() ? { cacheExpiresAt: expires } : {}) });
    }
  }
  const codex = [];
  if (!args.cli || args.cli === "codex") {
    const files = codexFiles().map((file) => ({ file, at: statSync(file).mtimeMs })).sort((x, y) => y.at - x.at);
    for (const { file, at } of files) {
      if (codex.length >= cap) break;
      const { head, tail } = sample(file);
      const meta = codexMeta(head);
      if (!meta.id || !meta.cwd || (args.project && meta.cwd !== args.project)) continue;
      const first = codexItems(head).find(({ item }) => item.type === "UserMessage");
      const rows = [...head, ...tail];
      sessions.push({ cli: "codex", id: meta.id, name: clip(oneLine(first ? codexText(first.item) : ""), 80), project: meta.cwd, state: codexOpen(rows) && Date.now() - at < 30000 ? "running" : "closed", lastActivity: at });
      codex.push(file);
    }
  }
  sessions.sort((x, y) => y.lastActivity - x.lastActivity);
  const quota = {};
  if (!args.cli || args.cli === "claude") quota.claude = claudeUsage();
  if (!args.cli || args.cli === "codex") {
    const newest = codex[0] && sample(codex[0]);
    quota.codex = newest ? codexQuota(newest.tail.length ? newest.tail : newest.head) : null;
  }
  out({ yesimbot: "result", sessions, quota });
}

// ---------------------------------------------------------------- read
// One line per message or call, newest last; "before" skips that many of the newest ones.
function messagesOf(cli, file) {
  const size = statSync(file).size;
  const rows = parseLines(size > 4 * 1024 * 1024 ? readRange(file, size - 4 * 1024 * 1024, size).toString("utf8").split("\n").slice(1).join("\n") : readFileSync(file, "utf8"));
  const items = [];
  if (cli === "claude") {
    for (const row of rows) {
      const content = row.message && row.message.content;
      if (row.type === "user") { const text = textOf(content).trim(); if (text && !text.startsWith("<")) items.push({ role: "user", at: row.timestamp, text }); }
      if (row.type === "assistant" && Array.isArray(content))
        for (const part of content) {
          if (part.type === "text" && part.text && part.text.trim()) items.push({ role: "assistant", at: row.timestamp, text: part.text.trim() });
          if (part.type === "tool_use") items.push({ role: "tool", at: row.timestamp, text: part.name + " " + oneLine(JSON.stringify(part.input || {})) });
        }
    }
  } else {
    for (const { at, item } of codexItems(rows)) {
      if (item.type === "UserMessage") items.push({ role: "user", at, text: codexText(item) });
      else if (item.type === "AgentMessage") items.push({ role: "assistant", at, text: codexText(item) });
      else if (item.type === "CommandExecution") items.push({ role: "tool", at, text: "bash " + oneLine(Array.isArray(item.command) ? item.command[item.command.length - 1] : item.command) });
      else if (item.type === "FileChange") items.push({ role: "tool", at, text: "edit_file " + Object.keys(item.changes || {}).join("、") });
    }
  }
  return items;
}
function cmdRead() {
  const file = args.cli === "codex" ? codexFile(args.id) : claudeFile(args.id);
  if (!file) return out({ yesimbot: "result", error: "not_found" });
  const items = messagesOf(args.cli, file);
  const limit = Math.max(1, Math.min(args.limit || 20, 50));
  const before = Math.max(0, args.before || 0);
  const end = items.length - before;
  const shown = items.slice(Math.max(0, end - limit), Math.max(0, end));
  out({ yesimbot: "result", total: items.length, before, messages: shown, older: Math.max(0, end - limit) });
}

// ---------------------------------------------------------------- stop
function cmdStop() {
  if (args.cli === "claude") {
    const entry = claudeAgents().find((row) => row.sessionId === args.id || row.id === args.id);
    run("claude", ["stop", entry ? entry.id : args.id]);
  }
  out({ yesimbot: "result", stopped: true });
}

// ---------------------------------------------------------------- run
function end(reason, detail) {
  out({ yesimbot: "end", reason, ...(detail ? { detail } : {}) });
  process.exit(0);
}
/** The session's project directory, once it is known: the report names it. */
function project(dir) {
  if (dir) out({ yesimbot: "info", project: dir });
}
function info(cacheExpiresAt, quota) {
  out({ yesimbot: "info", ...(cacheExpiresAt ? { cacheExpiresAt } : {}), ...(quota ? { quota } : {}) });
}
function classify(last, agent) {
  if (!last) return ["stopped", "会话没有任何动静，这一轮可能没有开始。"];
  const content = (last.message && last.message.content) || [];
  if (last.type === "assistant" && last.isApiErrorMessage) return ["failed", textOf(content)];
  if (last.type === "user" && /\[Request interrupted/.test(textOf(content))) return ["stopped", "会话的这一轮被打断了。"];
  if (last.type === "assistant" && (!Array.isArray(content) || !content.some((part) => part.type === "tool_use"))) return ["completed"];
  return ["stopped", agent ? "这一轮没有做完就停了。" : "会话的进程已经不在，这一轮没有做完。"];
}

async function followClaude(a, file, position, sessionId, requireGrowth, seed = [], copied = null) {
  let pos = position, pending = "", lastGrowth = Date.now(), grew = false, cache = null;
  const started = Date.now();
  const seen = [...seed];
  let last = seed.filter((row) => row.type === "user" || row.type === "assistant").pop() || null;
  let nextAgents = 0, agent = null;
  for (;;) {
    // Asked before the transcript is read: a session writes its last lines and then stops being busy, so whoever is seen
    // idle here has them all in the file. The other way round they are missed when they come while the CLI answers.
    if (Date.now() >= nextAgents) { agent = claudeAgents().find((row) => row.sessionId === sessionId) || null; nextAgents = Date.now() + POLL_MS; }
    const size = statSync(file).size;
    if (size > pos) {
      pending += readRange(file, pos, size).toString("utf8");
      pos = size;
      const lines = pending.split("\n");
      pending = lines.pop() || "";
      for (const line of lines) {
        const row = JSON.parse(line);
        if (row.type !== "user" && row.type !== "assistant") continue;
        if (copied && copied.has(row.uuid)) continue;
        out(row);
        seen.push(row);
        last = row;
        lastGrowth = Date.now();
        grew = true;
        if (row.type === "assistant") cache = claudeCache([row]) || cache;
      }
    }
    const asked = openQuestions(seen);
    const questions = asked.length ? asked : claudeWaiting(agent);
    if (questions.length && Date.now() - lastGrowth >= ASK_SETTLE_MS) {
      out({ yesimbot: "ask", questions });
      info(cache, claudeUsage());
      return end("asking");
    }
    const busy = agent && agent.status === "busy" && agent.state !== "done";
    const waited = Date.now() - lastGrowth;
    if (!busy && !questions.length && waited >= SETTLE_MS && (grew || !requireGrowth || Date.now() - started >= START_GRACE_MS)) {
      const [reason, detail] = classify(last, agent);
      info(cache, claudeUsage());
      return end(reason, detail);
    }
    await sleep(Math.min(POLL_MS, 500));
  }
}

async function runClaude(a) {
  const agents = claudeAgents();
  let entry = a.id ? agents.find((row) => row.sessionId === a.id || row.id === a.id) : null;
  if (!a.message) {
    if (!entry) return end("refused", "没有找到这个会话。");
    const file = claudeFile(entry.sessionId);
    if (!file) return end("refused", "没有找到这个会话的记录。");
    project(entry.cwd || (parseLines(readRange(file, 0, HEAD_BYTES).toString("utf8")).find((row) => row.cwd) || {}).cwd);
    if (claudeState(entry) === "asking") {
      out({ yesimbot: "ask", questions: claudeWaiting(entry) });
      return end("asking");
    }
    if (claudeState(entry) !== "running") {
      const rows = sample(file);
      info(claudeCache(rows.tail.length ? rows.tail : rows.head));
      return end("idle", "会话现在没有在运行。");
    }
    const rows = sample(file);
    return followClaude(a, file, rows.size, entry.sessionId, false, rows.tail.length ? rows.tail : rows.head);
  }
  let message = a.message;
  if (entry) {
    const state = claudeState(entry);
    if (state === "terminal" || state === "running") return end("refused", state === "terminal" ? "这个会话开在主人的终端里，不能往里发消息；可以只监视。" : "这个会话正在运行，等这一轮结束后再发；可以只监视。");
    const file0 = claudeFile(entry.sessionId);
    if (state === "asking" || (file0 && openQuestions(parseLines(readFileSync(file0, "utf8"))).length))
      message = "你刚才用 AskUserQuestion 提的问题被中断了，会话一直在等回答。这是主人对它的回答：\n" + a.message;
    if (state === "idle" || state === "asking") run("claude", ["stop", entry.id]);
  } else if (a.id) {
    const file0 = claudeFile(a.id);
    if (!file0) return end("refused", "没有找到这个会话。");
  }
  const sessionId = a.id ? (entry ? entry.sessionId : a.id) : null;
  const before = sessionId ? claudeFile(sessionId) : null;
  const position = before ? statSync(before).size : 0;
  const dir = a.project || (entry && entry.cwd) || (before && (parseLines(readRange(before, 0, HEAD_BYTES).toString("utf8")).find((row) => row.cwd) || {}).cwd);
  project(dir);
  const result = claudeStart({ ...a, id: sessionId, project: dir, saved: !!entry && entry.kind === "background" }, message);
  const printed = String(result.stdout || "") + String(result.stderr || "");
  if (result.status !== 0) return end("failed", clip(oneLine(printed) || "claude 没有启动。", 600));
  // Claude names the session the turn runs in: the one resumed, a new one, or a copy when it could not take the one resumed.
  const short = (printed.match(/\bbackgrounded\b\W+([0-9a-f]{8})\b/) || [])[1];
  let id = null;
  for (let i = 0; i < 20 && short && !id; i++) {
    const row = claudeAgents().find((item) => item.id === short);
    if (row) id = row.sessionId; else await sleep(200);
  }
  if (!id) return end("failed", clip(oneLine(printed) || "没有找到这一轮所在的会话。", 600));
  let file = null;
  for (let i = 0; i < 40 && !file; i++) { file = claudeFile(id); if (!file) await sleep(250); }
  if (!file) return end("failed", "没有找到这一轮所在会话的记录。");
  out({ yesimbot: "session", cli: "claude", id });
  if (id === sessionId) return followClaude(a, file, position, id, true);
  // A copy begins with the history it copied, which is no part of this turn.
  const copied = before ? new Set(parseLines(readFileSync(before, "utf8")).map((row) => row.uuid).filter(Boolean)) : null;
  return followClaude(a, file, 0, id, true, [], copied);
}

async function runCodex(a) {
  if (!a.message) {
    const file = a.id ? codexFile(a.id) : null;
    if (!file) return end("refused", "没有找到这个会话。");
    const { head, tail } = sample(file);
    project(codexMeta(head).cwd);
    const rows = tail.length ? tail : head;
    if (!codexOpen(rows)) { info(null, codexQuota(rows)); return end("idle", "会话现在没有在运行。"); }
    let pos = statSync(file).size, pending = "", lastGrowth = Date.now();
    for (;;) {
      const size = statSync(file).size;
      if (size > pos) {
        pending += readRange(file, pos, size).toString("utf8");
        pos = size;
        const lines = pending.split("\n");
        pending = lines.pop() || "";
        for (const line of lines) {
          const row = JSON.parse(line);
          const event = codexEvent(row);
          if (event) out(event);
          if (event && (event.type === "turn.completed" || event.type === "turn.aborted")) {
            info(null, codexQuota(parseLines(readFileSync(file, "utf8"))));
            return end(event.type === "turn.completed" ? "completed" : "stopped", event.type === "turn.aborted" ? "这一轮被打断了。" : undefined);
          }
        }
        lastGrowth = Date.now();
      }
      if (Date.now() - lastGrowth > 120000 && Date.now() - statSync(file).mtimeMs > 120000) return end("stopped", "会话没有再写入，进程可能已经不在了。");
      await sleep(Math.min(POLL_MS, 500));
    }
  }
  if (a.id) {
    const file = codexFile(a.id);
    if (!file) return end("refused", "没有找到这个会话。");
    const { head, tail } = sample(file);
    if (codexOpen(tail.length ? tail : head) && Date.now() - statSync(file).mtimeMs < 30000) return end("refused", "这个会话正在运行，等这一轮结束后再发；可以只监视。");
  }
  const argv = ["exec", ...(a.id ? ["resume"] : []), "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", ...(a.id ? [a.id] : []), "-"];
  const known = a.id && codexFile(a.id);
  const dir = a.project || (known && codexMeta(sample(known).head).cwd) || undefined;
  project(dir);
  const child = spawn("codex", argv, { cwd: dir, stdio: ["pipe", "pipe", "pipe"], shell: process.platform === "win32" });
  child.stdin.end(a.message);
  // What the CLI logs as an error besides its events says why a turn failed (an expired login, say).
  let buffered = "", completed = false, failure = "", sessionId = a.id;
  const errors = [];
  const take = (chunk) => {
    buffered += chunk.toString("utf8");
    const lines = buffered.split("\n");
    buffered = lines.pop() || "";
    for (const line of lines) {
      process.stdout.write(line + "\n");
      try { const event = JSON.parse(line); if (event.type === "thread.started") sessionId = event.thread_id; if (event.type === "turn.completed") completed = true; if (event.type === "turn.failed") failure = (event.error && event.error.message) || "failed"; }
      catch { if (/\bERROR\b/.test(line)) { const said = line.replace(/^\S+\s+ERROR\s+/, "").trim(); if (errors.length < 8 && !errors.includes(said)) errors.push(clip(said, 300)); } }
    }
  };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  child.on("error", (error) => end("failed", error.message));
  child.on("close", (code) => {
    if (buffered) process.stdout.write(buffered + "\n");
    const file = sessionId ? codexFile(sessionId) : null;
    info(null, file ? codexQuota(parseLines(readFileSync(file, "utf8"))) : null);
    if (completed && code === 0) end("completed");
    else if (failure) end("failed", [failure, ...errors].join("\n"));
    else end("stopped", ["codex 以退出码 " + code + " 结束。", ...errors].join("\n"));
  });
}

const runners = { list: cmdList, read: cmdRead, stop: cmdStop };
if (runners[args.cmd]) runners[args.cmd]();
else if (args.cmd === "run") (args.cli === "codex" ? runCodex : runClaude)(args).catch((error) => end("failed", String(error && error.message || error)));
else out({ yesimbot: "result", error: "unknown_command" });
`;
