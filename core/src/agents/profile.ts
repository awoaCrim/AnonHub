import type { ExecutionRole } from "../tasks/tool-execution.js";

/** How far a run reaches something the conversation's bot keeps. */
export type Access = "none" | "read" | "write";

/**
 * What one run of an agent may do besides its tools' own declarations: the one place plugins read instead of judging
 * roles themselves.
 */
export interface CapabilityProfile {
  readonly role: ExecutionRole;
  /** The conversation's long-term memory. */
  readonly memory: Access;
  /** The main bot's AGENTS.md. */
  readonly instructions: Access;
  /** Talks in the conversation itself; a run that does not hands its result to the conversation's bot. */
  readonly speaks: boolean;
  /** What the conversation's heartbeats look after. */
  readonly watchlist: Access;
  /** How much the conversation wants to hear from its heartbeats. */
  readonly preferences: Access;
  /** What it wants told passes the heartbeat gate: quiet hours, the daily limit, the cooldown, nothing twice. */
  readonly gated: boolean;
}

const PROFILES = {
  /** A turn of the conversation's bot. */
  conversation: { role: "main", memory: "write", instructions: "write", speaks: true, watchlist: "write", preferences: "write", gated: false },
  /** A silent schedule the conversation's bot does itself. */
  schedule: { role: "schedule", memory: "read", instructions: "read", speaks: false, watchlist: "none", preferences: "none", gated: false },
  /** A schedule given to another bot, which has its own AGENTS.md. */
  delegatedSchedule: { role: "schedule", memory: "none", instructions: "none", speaks: false, watchlist: "none", preferences: "none", gated: false },
  /** Work handed to a bot: what it needs is in its delegation. */
  task: { role: "task", memory: "none", instructions: "none", speaks: false, watchlist: "none", preferences: "none", gated: false },
} as const satisfies Record<string, CapabilityProfile>;

export const CONVERSATION_PROFILE: CapabilityProfile = PROFILES.conversation;

/** The profile of a background run; `agent`: another bot does it. */
export function backgroundProfile(role: Exclude<ExecutionRole, "main">, agent: boolean, heartbeat = false): CapabilityProfile {
  if (role === "task") return PROFILES.task;
  const profile = agent ? PROFILES.delegatedSchedule : PROFILES.schedule;
  return heartbeat ? { ...profile, watchlist: "write", preferences: "read", gated: true } : profile;
}
