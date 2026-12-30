import type { Json, ListedSession, Outcome, Question, RunArgs, SessionPage, StopResult, Timing } from "./protocol.js";

/** What one CLI is to the script; a further CLI is a further one of these. */
export interface Adapter {
  list(project: string | undefined): Promise<ListedSession[]>;
  /** How much of the plan is used; null when the CLI does not say. */
  quota(): Promise<string | null>;
  /** Undefined when there is no such session. */
  read(id: string, before: number, limit: number): Promise<SessionPage | undefined>;
  stop(id: string): Promise<StopResult>;
  run(args: RunArgs, timing: Timing, report: Report): Promise<Outcome>;
}

/** What a turn says while it runs. */
export interface Report {
  /** One of the CLI's own events. */
  event(row: Json): void;
  project(directory: string | undefined): void;
  waiting(): void;
  sending(): void;
  session(id: string): void;
  ask(questions: Question[]): void;
  info(cacheExpiresAt: number | null, quota: string | null): void;
  diagnostic(text: string): void;
}

/** At most this many sessions of a CLI are listed. */
export const LISTED_SESSIONS = 30;

/** The quota is asked beside the work itself: not getting it says so and costs nothing else. */
export function quotaOrNone(ask: () => Promise<string | null>, diagnostic: Report["diagnostic"]): Promise<string | null> {
  return ask().catch((error: unknown) => {
    diagnostic(`没有读到额度：${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
}

/** A page of a session's messages, counted from the newest. */
export function page(messages: SessionPage["messages"], before: number, limit: number): SessionPage {
  const end = messages.length - before;
  return { total: messages.length, before, older: Math.max(0, end - limit), messages: messages.slice(Math.max(0, end - limit), Math.max(0, end)) };
}
