import type { WorkStep } from "./steps.js";
import { workValue } from "./steps.js";

export const CODING_CLIS: readonly CodingCli[] = ["claude", "codex"];

export const CLI_NAMES: Record<CodingCli, string> = { codex: "Codex", claude: "Claude Code" };

/** Lines kept of what the CLI printed that is no event, for the failure text. */
const TAIL_LINES = 12;
/** Steps one run keeps; past it the run goes on and shows no more. */
export const EXECUTOR_STEPS_MAX = 1000;

/** How long one read of a job waits for it to end when nothing is waiting to be read. */
export const EXECUTOR_POLL_MS = 5000;

/** A coding CLI on the owner's computer, whose sessions the main bot manages. */
export type CodingCli = "claude" | "codex";

/** How a turn ended, as the script on the computer says. `refused`: nothing was sent. */
export type CodingEnd = "completed" | "stopped" | "failed" | "asking" | "idle" | "refused";

/** One question a session asked through AskUserQuestion. */
export interface CodingQuestion {
  question: string;
  options: string[];
}

type Json = Record<string, unknown>;

/** A shell job on the computer as one read of it shows it (`computer.shell` `job`). */
export interface ShellJob {
  state: "running" | "exited" | "stopped";
  exitCode?: number | null;
  stopReason?: string;
  /** The text of bytes `from` to `to` of its combined output. */
  output: string;
  from: number;
  to: number;
  /** Bytes of that range the computer no longer holds. */
  omitted: number;
  /** All its output so far, in bytes. */
  total: number;
}

/** What a run needs of a computer: files in its workspace and background shell jobs, through the devices Core already drives. */
export interface ComputerShell {
  readonly platform: "win32" | "darwin" | "linux";
  /** Writes a text file at a path relative to the computer's workspace. */
  write(path: string, text: string): Promise<void>;
  /** Starts a command in the workspace as a background job and returns its ID. */
  start(command: string): Promise<string>;
  /** Reads a job's output from byte `offset`, waiting up to `waitMs` for it to end; undefined when the computer no longer has the job. */
  read(job: string, offset: number, waitMs: number): Promise<ShellJob | undefined>;
  stop(job: string): Promise<void>;
}

/**
 * One run's JSONL output as it arrives: the CLI's session, its calls as the console's steps, the latest words and the final
 * message. Lines that are no JSON (stderr shares the job's output) only feed `tail`.
 */
export class ExecutorStream {
  readonly steps: WorkStep[] = [];
  session?: string;
  final?: string;
  /** The error the CLI reported itself. */
  failure?: string;
  /** The latest error event, which may be only a retry. */
  lastError?: string;
  /** How the script says the turn ended; absent while it runs. */
  ended?: { reason: CodingEnd; detail?: string };
  /** What a session waits on, when it asked. */
  questions: CodingQuestion[] = [];
  /** When the prompt cache of the session runs out, and the quota the CLI shows. */
  cacheExpiresAt?: number;
  quota?: string;
  /** The session's project directory, as the script found it. */
  project?: string;
  private readonly byId = new Map<string, WorkStep>();
  private readonly lines: string[] = [];

  constructor(
    readonly cli: CodingCli,
    private readonly now: () => number,
  ) {}

  /** What the CLI printed last that was no event. */
  get tail(): string {
    return this.lines.join("\n");
  }

  feed(line: string) {
    const text = line.trim();
    if (!text) return;
    let event: Json;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an event");
      event = parsed as Json;
    } catch {
      this.lines.push(text.slice(0, 500));
      if (this.lines.length > TAIL_LINES) this.lines.shift();
      return;
    }
    if (typeof event.yesimbot === "string") this.control(event);
    else if (this.cli === "codex") this.codex(event);
    else this.claude(event);
  }

  /** What a running task has done so far, for the main conversation's overtime notice. */
  progress(): string {
    if (!this.steps.length) return "它还没有执行任何操作。";
    const recent = this.steps
      .slice(-8)
      .map((step, index) => `${index + 1}. ${step.tool} ${oneLine(step.input)}`)
      .join("\n");
    return `它到现在一共执行了 ${this.steps.length} 步，最近 ${Math.min(8, this.steps.length)} 步：\n${recent}`;
  }

  /** The script's own lines: how the turn ended, the questions it waits on, the session, cache and quota. */
  private control(event: Json) {
    switch (event.yesimbot) {
      case "end":
        this.ended = { reason: event.reason as CodingEnd, ...(typeof event.detail === "string" ? { detail: event.detail } : {}) };
        return;
      case "ask":
        this.questions = (Array.isArray(event.questions) ? (event.questions as Json[]) : []).map((item) => ({
          question: String(item.question ?? ""),
          options: (Array.isArray(item.options) ? (item.options as Json[]) : []).map((option) => String(option.label ?? option)),
        }));
        return;
      case "session":
        if (typeof event.id === "string") this.session = event.id;
        return;
      case "info":
        if (typeof event.cacheExpiresAt === "number") this.cacheExpiresAt = event.cacheExpiresAt;
        if (typeof event.quota === "string") this.quota = event.quota;
        if (typeof event.project === "string") this.project = event.project;
        return;
    }
  }

  private codex(event: Json) {
    switch (event.type) {
      case "thread.started":
        if (typeof event.thread_id === "string") this.session = event.thread_id;
        return;
      case "item.started":
      case "item.updated":
      case "item.completed": {
        const item = event.item as Json | undefined;
        if (!item || typeof item.id !== "string") return;
        const done = event.type === "item.completed";
        switch (item.type) {
          case "agent_message":
            if (done && typeof item.text === "string" && item.text.trim()) this.final = item.text.trim();
            return;
          case "command_execution":
            return this.step(item.id, "bash", { command: item.command }, done, item.status === "failed", {
              exitCode: item.exit_code ?? null,
              stdout: item.aggregated_output ?? "",
            });
          case "file_change":
            return this.step(
              item.id,
              "edit_file",
              { path: codexChangedPaths(item.changes), changes: item.changes },
              done,
              item.status === "failed",
              item.status,
            );
          case "mcp_tool_call":
            return this.step(item.id, `${String(item.server)}.${String(item.tool)}`, item.arguments, done, item.status === "failed", item.result ?? item.error);
          case "web_search":
            return this.step(item.id, "search_web", { query: item.query }, done, false, undefined);
          default:
            return;
        }
      }
      case "turn.failed":
        this.failure = errorText((event.error as Json | undefined)?.message);
        return;
      case "error":
        this.lastError = errorText(event.message);
        return;
    }
  }

  private claude(event: Json) {
    if (typeof event.sessionId === "string") this.session = event.sessionId;
    const content = (event.message as Json | undefined)?.content;
    switch (event.type) {
      case "assistant":
        if (!Array.isArray(content)) return;
        for (const block of content as Json[]) {
          if (block.type === "text" && typeof block.text === "string" && block.text.trim()) this.final = block.text.trim();
          if (block.type === "tool_use" && typeof block.id === "string")
            this.step(block.id, ...claudeStep(String(block.name), (block.input ?? {}) as Json), false, false, undefined);
        }
        return;
      case "user":
        if (!Array.isArray(content)) return;
        for (const block of content as Json[]) {
          if (block.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
          const step = this.byId.get(block.tool_use_id);
          const output =
            typeof block.content === "string"
              ? block.content
              : Array.isArray(block.content)
                ? (block.content as Json[]).map((part) => String(part.text ?? "")).join("\n")
                : "";
          if (step) this.step(step.id, step.tool, step.input, true, block.is_error === true, step.tool === "bash" ? { stdout: output } : output);
        }
        return;
    }
  }

  private step(id: string, tool: string, input: unknown, done: boolean, failed: boolean, output: unknown) {
    let step = this.byId.get(id);
    if (!step) {
      if (this.steps.length >= EXECUTOR_STEPS_MAX) return;
      step = { id, tool, input: workValue(input), status: "running", at: this.now() };
      this.byId.set(id, step);
      this.steps.push(step);
    }
    if (!done) return;
    step.input = workValue(input);
    step.output = workValue(output);
    step.status = failed ? "failed" : "ok";
  }
}

/** The command that runs the script file `script` with the arguments file `args` on the computer, through the client's own Node. */
export function scriptCommand(platform: ComputerShell["platform"], script: string, args: string): string {
  // The client may be an Electron app, whose binary runs as Node only with this variable; the script clears it again for the CLIs.
  return platform === "win32"
    ? `$env:ELECTRON_RUN_AS_NODE='1'; & $env:YESIMBOT_NODE ${script} ${args}`
    : `ELECTRON_RUN_AS_NODE=1 "$YESIMBOT_NODE" ${script} ${args}`;
}

function errorText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function oneLine(input: unknown): string {
  const value =
    input && typeof input === "object" ? ((input as Json).command ?? (input as Json).file_path ?? (input as Json).path ?? JSON.stringify(input)) : input;
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .slice(0, 120);
}

/**
 * Follows a job's output from byte `offset` until the job ended and everything it wrote was read, feeding each line to
 * `stream`. A read cuts bytes anywhere, so only whole characters are taken and the rest is read again; a range the
 * computer no longer holds is skipped. Throws `executor_job_gone` when the computer no longer has the job.
 */
export async function followJob(shell: ComputerShell, job: string, stream: { feed(line: string): void }, poll = EXECUTOR_POLL_MS): Promise<ShellJob> {
  let offset = 0;
  let pending = "";
  let wait = 0;
  for (;;) {
    const view = await shell.read(job, offset, wait);
    if (!view) throw new Error("executor_job_gone");
    let text = view.output;
    if (view.omitted) {
      // Part of the range is gone: the line it cut is lost with it.
      pending = "";
      offset = view.to;
      text = "";
    } else {
      // A trailing replacement character is a character cut by the read: it is read again with the next bytes.
      if (text.endsWith("�") && view.state === "running") text = text.slice(0, -1);
      offset = view.from + Buffer.byteLength(text);
    }
    pending += text;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) stream.feed(line);
    const drained = offset >= view.total || (!text && !view.omitted);
    if (view.state !== "running" && drained) {
      stream.feed(pending);
      return view;
    }
    wait = offset < view.total ? 0 : poll;
  }
}

/**
 * A Claude Code tool call as the console's steps name the same work (`write_file`, `read_webpage`…), with the field that
 * says what it was about; a tool of its own keeps its name.
 */
function claudeStep(name: string, input: Json): [string, unknown] {
  switch (name) {
    case "Bash":
      return ["bash", input];
    case "Read":
      return ["read_file", { path: input.file_path }];
    case "Write":
      return ["write_file", { path: input.file_path }];
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return ["edit_file", { path: input.file_path ?? input.notebook_path }];
    case "Glob":
    case "LS":
      return ["list_files", { path: input.pattern ?? input.path }];
    case "Grep":
      return ["search_files", { query: input.pattern, path: input.path }];
    case "WebFetch":
      return ["read_webpage", { url: input.url }];
    case "WebSearch":
      return ["search_web", { query: input.query }];
    case "TodoWrite":
      return ["task_plan", input];
    default:
      return [name, input];
  }
}

/** The files a Codex file change touched, as one line. */
function codexChangedPaths(changes: unknown): string | undefined {
  if (!Array.isArray(changes)) return undefined;
  const paths = changes.map((change) => (change && typeof change === "object" ? (change as Json).path : undefined)).filter((path) => typeof path === "string");
  return paths.length ? paths.join("、") : undefined;
}
