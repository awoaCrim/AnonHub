import { isTimeZone } from "@yesimbot/foundation";
import { CronExpressionParser } from "cron-parser";
import type { CronExpression } from "cron-parser";

import { reject } from "./errors.js";
import type { ScheduleCreateInput } from "./types.js";

export const MAX_TITLE_LENGTH = 120;

export const MAX_PROMPT_LENGTH = 16_000;

export const MAX_NOTES_LENGTH = 16_000;

export const MAX_AGENT_LENGTH = 40;

/** An occurrence that came due while the bot was down still runs once if it is at most this late. */
export const REPLAY_GRACE_MS = 10 * 60_000;

const RFC_3339_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** The rule half of a schedule before validation: at most one of `at`/`cron` is expected. */
export type ScheduleRuleShape = { kind: "once" | "cron"; at?: string; cron?: string };

/** A validated rule: exactly one of `at` or `cron` is defined; a cron is read in its own time zone. */
export type ScheduleRule = { kind: "once"; at: string } | { kind: "cron"; cron: string; timeZone: string };

/** The configured limits a schedule is checked against. */
export interface ScheduleLimits {
  readonly minCronIntervalMinutes: number;
  readonly maxEnabledSchedules: number;
}

/** Computes the next occurrence strictly after `after` for a five-field cron read in `timeZone`. */
export function nextCronRunAt(cron: string, after: Date, timeZone: string): string {
  const interval = CronExpressionParser.parse(cron, {
    currentDate: after,
    tz: timeZone,
    // cron-parser v5 defaults missing fields to a leading second field with
    // `strict: false`; we pre-validate the five-field shape ourselves.
    strict: false,
  });
  return interval.next().toDate().toISOString();
}

/** The next run instant for a rule after `after`: the once instant, or the next cron occurrence. */
export function nextRunAt(rule: ScheduleRule, after: Date): string {
  if (rule.kind === "once") return new Date(rule.at).toISOString();
  return nextCronRunAt(rule.cron, after, rule.timeZone);
}

/** Validates a full create input against the title, prompt and rule limits. */
export function validateCreate(input: ScheduleCreateInput, now: Date, minCronIntervalMinutes: number, timeZone: string): ScheduleRule {
  if (input.title.length === 0) throw reject("invalid_schedule", "title must not be empty");
  if (input.title.length > MAX_TITLE_LENGTH) {
    throw reject("invalid_schedule", `title must not exceed ${MAX_TITLE_LENGTH} characters`);
  }
  if (input.prompt.length === 0) throw reject("invalid_schedule", "prompt must not be empty");
  if (input.prompt.length > MAX_PROMPT_LENGTH) {
    throw reject("invalid_schedule", `prompt must not exceed ${MAX_PROMPT_LENGTH} characters`);
  }
  if (input.delivery !== undefined && input.delivery !== "channel" && input.delivery !== "silent") {
    throw reject("invalid_schedule", "invalid delivery");
  }
  return validateRule(input, now, minCronIntervalMinutes, timeZone);
}

/** Validates that exactly one canonical rule form is present and usable after `now`. */
export function validateRule(rule: ScheduleRuleShape, now: Date, minCronIntervalMinutes: number, timeZone: string): ScheduleRule {
  if ((rule.at === undefined) === (rule.cron === undefined)) {
    throw reject("invalid_schedule", "schedule must provide exactly one of at or cron");
  }
  if (rule.at !== undefined) {
    if (rule.kind !== "once") throw reject("invalid_schedule", "at is only valid for a once schedule");
    if (!RFC_3339_INSTANT.test(rule.at)) throw reject("invalid_schedule", "at must be an RFC 3339 instant");
    const time = Date.parse(rule.at);
    if (Number.isNaN(time)) throw reject("invalid_schedule", "at must be an RFC 3339 instant");
    if (time <= now.getTime()) throw reject("invalid_schedule", "at must be in the future");
    return { kind: "once", at: rule.at };
  }
  if (rule.kind !== "cron") throw reject("invalid_schedule", "cron is only valid for a recurring schedule");
  // The exactly-one guard above excludes the both-absent case, so cron is defined here.
  if (!isFiveFieldCron(rule.cron!)) {
    throw reject("invalid_schedule", "cron must have exactly five whitespace-separated fields");
  }
  if (!isTimeZone(timeZone)) throw reject("invalid_schedule", "unknown time zone");
  verifyMinCronInterval(rule.cron!, now, minCronIntervalMinutes, timeZone);
  return { kind: "cron", cron: rule.cron!, timeZone };
}

function isFiveFieldCron(cron: string): boolean {
  return cron.trim().split(/\s+/).length === 5;
}

function verifyMinCronInterval(cron: string, now: Date, minutes: number, timeZone: string): void {
  let interval: CronExpression;
  try {
    interval = CronExpressionParser.parse(cron, { currentDate: now, tz: timeZone, strict: false });
  } catch {
    throw reject("invalid_schedule", "invalid cron expression");
  }
  const minimum = minutes * 60_000;
  let previous: number | null = null;
  // A gap below the minimum anywhere in the pattern must be rejected, so check
  // every consecutive gap over a generous horizon instead of a single pair.
  for (let i = 0; i < 200; i++) {
    let current: number;
    try {
      current = interval.next().toDate().getTime();
    } catch {
      throw reject("invalid_schedule", "invalid cron expression");
    }
    if (previous !== null && current - previous < minimum) {
      throw reject("invalid_schedule", `cron interval must be at least ${minutes} minutes`);
    }
    previous = current;
  }
}
