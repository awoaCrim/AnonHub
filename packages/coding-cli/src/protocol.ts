/**
 * What Core and the script on the user's computer say to each other. Core runs `node coding.mjs <args.json>`; the
 * script prints JSON lines on stdout: `list`, `read` and `stop` print one `result`, `run` forwards the CLI's own events
 * between its lines and closes with one `end`. The exit code says the same as the last line (`EXIT_CODES`).
 */
export type CodingCli = "claude" | "codex" | "muse";

/** How a turn ended. `refused`: nothing was sent. */
export type CodingEnd = "completed" | "stopped" | "failed" | "asking" | "idle" | "refused";

export type Json = Record<string, unknown>;

export interface Question {
  question: string;
  options: { label: string }[];
}

/** How often and how long the script waits (ms); the tests shorten them. */
export interface Timing {
  /** Between two looks at the CLI's list of sessions. */
  pollMs: number;
  /** A turn that is no longer busy has ended once its transcript is quiet this long. */
  settleMs: number;
  /** A turn just sent may take this long to write its first line. */
  startGraceMs: number;
  /** A question is reported once the transcript is quiet this long. */
  askSettleMs: number;
}

export type ScriptArgs = Partial<Timing> & (ListArgs | ReadArgs | StopArgs | RunArgs);

export interface ListArgs {
  cmd: "list";
  cli?: CodingCli;
  project?: string;
}

export interface ReadArgs {
  cmd: "read";
  cli: CodingCli;
  id: string;
  /** Skips this many of the newest messages. */
  before?: number;
  limit?: number;
}

export interface StopArgs {
  cmd: "stop";
  cli: CodingCli;
  id: string;
}

export interface RunArgs {
  cmd: "run";
  cli: CodingCli;
  /** The session to go on in; absent: a new one in `project`. */
  id?: string;
  project?: string;
  name?: string;
  /** What is sent, once the session's turn under way has ended; absent: that turn is only watched. */
  message?: string;
  /** The message was written before the session's last turn ended, so it answers no question that turn asked. */
  queued?: boolean;
  /** Whether the CLI works without asking for permission; otherwise under the user's own settings of that CLI. */
  skipPermissions: boolean;
}

export type SessionState = "running" | "terminal" | "idle" | "asking" | "closed";

export interface ListedSession {
  cli: CodingCli;
  id: string;
  name: string;
  project: string;
  state: SessionState;
  lastActivity: number;
  cacheExpiresAt?: number;
}

export interface SessionMessage {
  role: "user" | "assistant" | "tool";
  at?: string;
  text: string;
}

export interface SessionPage {
  total: number;
  before: number;
  older: number;
  messages: SessionMessage[];
}

/** Whether a stop took effect. `not_running`: there was nothing to stop; `not_ours`: the turn was started elsewhere and is left alone. */
export type StopResult = { stopped: true } | { stopped: false; reason: "not_running" | "not_ours" | "still_running"; detail: string };

export interface Outcome {
  reason: CodingEnd;
  detail?: string;
}

/** The script's own lines; every other JSON line is an event of the CLI. */
export type ScriptLine =
  | ({ yesimbot: "result" } & Json)
  | ({ yesimbot: "end" } & Outcome)
  /** The message waits for the session's turn under way to end. */
  | { yesimbot: "waiting" }
  /** The message goes out now; before this line nothing of the session was touched. */
  | { yesimbot: "sending" }
  | { yesimbot: "session"; cli: CodingCli; id: string }
  | { yesimbot: "ask"; questions: Question[] }
  | { yesimbot: "info"; project?: string; cacheExpiresAt?: number; quota?: string }
  /** A line of the CLI that is no event, or something the script could not do that does not end the turn. */
  | { yesimbot: "diagnostic"; text: string };

/** 0: it did what was asked; 1: it failed; 2: it refused and changed nothing; 3: the turn was stopped. */
export const EXIT_CODES: Record<CodingEnd, number> = { completed: 0, asking: 0, idle: 0, failed: 1, refused: 2, stopped: 3 };
