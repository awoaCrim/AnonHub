import { DEFAULT_CONTEXT_WINDOW } from "../models/config.js";

/**
 * Traditional compaction of a background bot's session (user, 2026-12-08, after Grokbot's Peer Bots), run by pi: once the
 * window minus the input is down to `reserveTokens`, the older history becomes one handoff summary, written by the bot's
 * own model, and requests carry the pinned prefix, that summary and the latest messages. Only the main bot has Magic
 * Context.
 */
export interface CompactionSettings {
  /** What must stay free below the model's window: the summary's output and the next step. */
  readonly reserveTokens: number;
  /** The latest messages kept after a compaction, as a share of the window (%); at least the last whole step. */
  readonly recentPercent: number;
  /** A session idle this long (minutes) and `idlePercent` full is compacted before it carries on; 0: never. */
  readonly idleMinutes: number;
  readonly idlePercent: number;
  /** Past this many characters a compaction also merges the bot's lessons; 0: never. */
  readonly lessonsMergeChars: number;
}

export const DEFAULT_COMPACTION: CompactionSettings = { reserveTokens: 32768, recentPercent: 25, idleMinutes: 60, idlePercent: 50, lessonsMergeChars: 12000 };

/** The configured settings, each absent one at its default. */
export function compactionSettings(config: Partial<Record<keyof CompactionSettings, number | undefined>> | undefined): CompactionSettings {
  const value = (key: keyof CompactionSettings) => config?.[key] ?? DEFAULT_COMPACTION[key];
  return {
    reserveTokens: value("reserveTokens"),
    recentPercent: value("recentPercent"),
    idleMinutes: value("idleMinutes"),
    idlePercent: value("idlePercent"),
    lessonsMergeChars: value("lessonsMergeChars"),
  };
}

/** The latest compaction of a session, kept with its task: requests show the summary, then the session from `keepFrom` on. */
export interface CompactionState {
  readonly summary: string;
  /** The stored entry the kept messages start at; absent from the history, everything before the current turn was summarized. */
  readonly keepFrom: string;
  readonly at: number;
}

export interface WorkerModelLimit {
  readonly context: number;
  readonly output: number;
}

export const SUMMARY_HEADER =
  "（交接，不是新的要求）这个会话较早的经过已从请求里省去，完整的还在任务记录里。下面是当时写下的交接，已经做成的不要重做，现场先核实再接着用。";

/** The model's window, or the default one for a model of unknown window. */
export function workerWindow(limit?: WorkerModelLimit): number {
  return positiveInteger(limit?.context) ? limit.context : DEFAULT_CONTEXT_WINDOW;
}

/** Whether a session carried on has idled long enough, and is full enough, to be compacted before it carries on. */
export function idleDue(
  record: { readonly conversation?: string; readonly ranAt?: number; readonly contextFill?: number },
  settings: CompactionSettings,
  now: number,
): boolean {
  if (record.conversation === undefined || settings.idleMinutes <= 0 || record.ranAt === undefined) return false;
  return now - record.ranAt >= settings.idleMinutes * 60_000 && (record.contextFill ?? 0) * 100 >= settings.idlePercent;
}

const LESSONS_MARK = "【经验】";
const HANDOFF_MARK = "【交接】";
/** What lessons hold, wherever a bot writes them. Production, 2026-12-23: a heartbeat added a dated paragraph on each run. */
export const LESSONS_RULE =
  "只写以后做同类事通用的做法（环境、入口、有效做法、要避开的坑），不记流水账：某一次运行的结果、时间和编号都不写；同一件事有新发现，就改进原来那段，不另加一段。不写人和对话内容，不写价格、汇率这类会变的数值，不记密码、cookie、token 或验证码。";
const UNCHANGED = "无变化";

/** The summary request: the older history as text, the bot's lessons, and what to write. */
export function compactionRequest(history: string, lessons: string, merge: boolean): { system: string; prompt: string } {
  return {
    system: "你在给一个还没做完的后台任务写交接。较早的经过要从上下文里省去，之后只靠这份交接和最近的几步接着做。",
    prompt: [
      `较早的经过：\n${history}`,
      `现在的经验：\n${lessons.trim() || "（还没有）"}`,
      `按下面两节输出，不要别的内容：\n${HANDOFF_MARK}目标和仍然有效的全部要求（包括中途补充的）、已经做成并核实的、关键事实和依据、用到的文件、地址和现场状态、试过无效的做法、剩下的步骤。不写密码、cookie、token 或验证码，只写它们存在哪里。\n${LESSONS_MARK}这段经过里摸清的、以后做事还用得上的做法，和现在的经验合成一份整段写出。${LESSONS_RULE}${merge ? "现在的经验太长，合并重复的、删掉过时的。" : ""}没有要改的就只写「${UNCHANGED}」。`,
    ].join("\n\n"),
  };
}

/** The handoff and, when the summary rewrote them, the lessons; without the marks the whole text is the handoff. */
export function parseCompaction(text: string): { handoff: string; lessons?: string } {
  const at = text.indexOf(LESSONS_MARK);
  const head = (at < 0 ? text : text.slice(0, at)).replace(HANDOFF_MARK, "").trim();
  const lessons = at < 0 ? "" : text.slice(at + LESSONS_MARK.length).trim();
  return { handoff: head, ...(lessons && !lessons.startsWith(UNCHANGED) ? { lessons } : {}) };
}

function positiveInteger(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}
