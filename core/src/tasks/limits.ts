/** The settings of background tasks (`tasks` in the config); the config's defaults are these. */
export interface TaskLimits {
  /** The longest time limit the main conversation may give a task (minutes); it only reminds, never stops. */
  readonly maxMinutes: number;
  /** A silent schedule's background run stops after this long: nobody watches it to extend or end it. */
  readonly scheduleMinutes: number;
  /**
   * Tasks in a row that carry on unfinished work without the user (each created in the turn that received the previous
   * one's result). The bot keeps pushing, but a chain this long stops and reports instead of looping. A user message
   * starts a new chain.
   */
  readonly maxContinuations: number;
  /** Background tasks run side by side, at most this many at once; more wait for a free slot. */
  readonly maxRunning: number;
  /** Subagents one task, or one conversation's main bot, runs side by side, at most this many at once; more wait for a free slot. */
  readonly maxSubagents: number;
  /** The main bot's own subagent, which its turn waits for: the most model requests it makes. */
  readonly lookupSteps: number;
  /** The longest the turn waits for it (seconds). */
  readonly lookupSeconds: number;
  /**
   * A handoff nobody handled for this long ends its task (SakuraFrp check-ins waited 2.5–4.6 days while the daily
   * schedule kept creating new tasks).
   */
  readonly handoffHours: number;
  /**
   * While the model service is down (rate limit, unavailable, network, timeout) a task waits, longer each time, and
   * carries on; it fails once it has waited this long without getting anywhere (minutes). One wait of 60 s used to be
   * all: 500s and network drops that outlasted it failed tasks that had not run a single tool.
   */
  readonly outageMinutes: number;
  /** Claude Code / Codex turns the bot sends run without asking for permission; off: under the user's own settings of that CLI. */
  readonly codingSkipPermissions: boolean;
}

export const DEFAULT_TASK_LIMITS: TaskLimits = {
  maxMinutes: 480,
  scheduleMinutes: 60,
  maxContinuations: 5,
  maxRunning: 4,
  maxSubagents: 3,
  lookupSteps: 15,
  lookupSeconds: 120,
  handoffHours: 24,
  outageMinutes: 30,
  codingSkipPermissions: true,
};

/** The longest work a bot is handed in one go: a delegation to a 子 bot, or a subagent's instruction. */
export const MAX_TASK_INSTRUCTION = 16000;

/** The shortest time limit a task can have (minutes). */
export const MIN_TASK_MINUTES = 5;

/** A task can wait for others (`after`, at most this many) and gets their reports. */
export const MAX_TASK_AFTER = 8;
