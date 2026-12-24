import { rejectedTaskReportDraft } from "./failure.js";
import type { WorkStep } from "./steps.js";
import { callOutcome, REPORTING_TOOLS } from "./worker-guard.js";

/** The latest steps told of a running task. */
const RECENT_STEPS = 8;
/** What one step did, in characters. */
const STEP_POINTS = 60;
/** The worker's latest words, in characters. */
const WORDS_POINTS = 200;
/** Input fields that say what a call without a description was about, each cut short; never what was typed or sent. */
const SUBJECT_FIELDS = ["action", "tool", "path", "url", "query", "command"] as const;

/** A running task as the main conversation reads it in a list: how many steps, and the one under way or last done. */
export interface TaskProgress {
  readonly steps: number;
  readonly lastStep?: string;
  /** When the model last answered, and what the run waits for: a stuck run tells itself from a slow one. */
  readonly lastAnswerAt?: string;
  readonly waiting?: string;
}

/** The same task asked for by its id. */
export interface TaskProgressDetail extends Omit<TaskProgress, "lastStep"> {
  readonly runningFor?: string;
  readonly recentSteps?: readonly string[];
  readonly lastWords?: string;
}

/** The steps of the run since `startedAt` that did something; reporting and planning are no work. */
export function workSteps(steps: readonly WorkStep[], startedAt = 0): WorkStep[] {
  return steps.filter((step) => !REPORTING_TOOLS.has(step.tool) && (step.at === undefined || step.at >= startedAt));
}

export function recentSteps(steps: readonly WorkStep[], now: number): string[] {
  return steps.slice(-RECENT_STEPS).map((step) => stepSummary(step, now));
}

/**
 * One step in one short line: what it did, how it ended and how long it took. Never its output nor its input as it was
 * given: the main conversation reads this, and a few whole ones would fill its context.
 */
export function stepSummary(step: WorkStep, now: number): string {
  const what = clip(rejectedTaskReportDraft(subject(step)), STEP_POINTS);
  if (step.status === "running") return `${what}：进行中${step.at === undefined ? "" : `，已 ${duration(now - step.at)}`}`;
  const took = step.at !== undefined && step.endedAt !== undefined ? `，${duration(step.endedAt - step.at)}` : "";
  return `${what}：${outcome(step)}${took}`;
}

/** What the worker last wrote, cut short. */
export function shortWords(words: string): string {
  return clip(rejectedTaskReportDraft(words), WORDS_POINTS);
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 1) return "不到 1 秒";
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  return `${Math.floor(minutes / 60)} 小时${minutes % 60 ? ` ${minutes % 60} 分钟` : ""}`;
}

function subject(step: WorkStep): string {
  const input = object(step.input);
  if (typeof input.description === "string" && input.description.trim()) return input.description;
  const about = SUBJECT_FIELDS.flatMap((field) => {
    const value = input[field];
    if (typeof value !== "string" || !value) return [];
    // A path's end names the file; its start would take the whole line.
    return [field === "path" ? value.split(/[\\/]/).slice(-2).join("/") : value];
  });
  return [step.tool, ...about].join(" ");
}

function outcome(step: WorkStep): string {
  if (step.status === "unknown") return "结果未知";
  if (step.status === "ok") return "完成";
  const result = object(step.output);
  const exitCode = object(result.output).exitCode ?? result.exitCode;
  if (typeof exitCode === "number" && exitCode !== 0) return `失败，退出码 ${exitCode}`;
  const said = callOutcome(step.output, typeof step.output !== "object");
  return said === "完成" || said === "出错" ? "失败" : `失败，${clip(said.replace(/^失败 /, ""), STEP_POINTS)}`;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function clip(text: string, points: number): string {
  const line = Array.from(text.replace(/\s+/g, " ").trim());
  return line.length > points ? `${line.slice(0, points).join("")}…` : line.join("");
}
