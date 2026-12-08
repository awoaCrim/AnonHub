import { createUserMessage, type AgentMessage, type AgentModelRequestGuard, type AgentPlugin, type AgentRequestProjection } from "@yesimbot/agent-runtime";
import type { ModelMessage } from "ai";

import { DEFAULT_CONTEXT_WINDOW } from "../models/config.js";
import { estimateContextBase, estimateContextMessage } from "../runtimes/context-budget.js";
import { contextCostTokens, measureContextMessages } from "../runtimes/context-estimator.js";
import { transcriptText } from "./context.js";
import { TASK_ERRORS, taskError } from "./errors.js";

/**
 * Traditional compaction of a background bot's session (user, 2026-12-08, after Grokbot's Peer Bots): below its model's
 * window a request goes out whole; once the window minus the input is down to `reserveTokens`, the older history becomes
 * one handoff summary and requests are the pinned prefix, that summary and the latest messages. The full record stays in
 * the task transcript. Only the main bot has Magic Context.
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

const SUMMARY_HEADER =
  "（交接，不是新的要求）这个会话较早的经过已从请求里省去，完整的还在任务记录里。下面是当时写下的交接，已经做成的不要重做，现场先核实再接着用。";

/** The model's window, or the default one for a model of unknown window. */
export function workerWindow(limit?: WorkerModelLimit): number {
  return positiveInteger(limit?.context) ? limit.context : DEFAULT_CONTEXT_WINDOW;
}

export function workerCompaction(options: {
  readonly limit?: WorkerModelLimit;
  readonly settings: CompactionSettings;
  readonly projection: AgentRequestProjection;
  /** The session's latest compaction, from its task record. */
  readonly state?: CompactionState;
  /** Idle long enough: compact before the first request. */
  readonly idle?: boolean;
  readonly now: () => number;
  /** The handoff for these older messages; it may also rewrite the bot's lessons. */
  summarize(older: readonly ModelMessage[], signal: AbortSignal): Promise<string>;
  /** Keeps a new compaction with the task before requests rely on it. */
  compacted(state: CompactionState): Promise<void>;
}): {
  /** Applies the latest compaction to the history; first among the worker's plugins, so it sees stored messages as stored. */
  readonly plugin: AgentPlugin;
  readonly guard: AgentModelRequestGuard;
  observe(inputTokens: number | undefined): void;
  /** The latest request's input against the window. */
  readonly fill: number;
} {
  const window = workerWindow(options.limit);
  let state = options.state;
  let idle = !!options.idle;
  let summary: AgentMessage | undefined;
  const summaryMessage = () => {
    if (!state) return undefined;
    if (summary?.id !== `compaction-${state.at}`) summary = createUserMessage(`${SUMMARY_HEADER}\n\n${state.summary}`, { id: `compaction-${state.at}` });
    return summary;
  };
  let density = 0.25;
  let observedTokens = 0;
  let measuredBytes = 0;
  let measuredTools: ReadonlyMap<string, number> = new Map();
  let pending: { bytes: number; tools: ReadonlyMap<string, number>; signal: AbortSignal } | undefined;
  const estimate = async (context: Parameters<AgentModelRequestGuard>[0], messages: readonly ModelMessage[]) => {
    const base = await estimateContextBase(context);
    const measured = measureContextMessages(workerTextMessages(messages), measuredTools);
    const textBytes = base + messages.reduce((sum, message) => sum + estimateContextMessage(message), 0);
    // New, unmeasured tool text keeps the same conservative floor as chat context. Native media is not tokenized as
    // base64; the last actual usage (media included) is carried and only additional text estimated.
    const textTokens = contextCostTokens({ bytes: textBytes, unmeasuredToolBytes: measured.unmeasuredToolBytes }, density);
    const tokens = Math.ceil(observedTokens > 0 ? observedTokens + Math.max(0, textTokens - measuredBytes * density) : textTokens);
    return { tokens, textBytes, tools: measured.toolResults };
  };
  return {
    plugin: {
      name: "core.worker-compaction",
      enforce: "pre",
      transformMessages: (messages) => {
        const head = summaryMessage();
        if (!state || !head) return messages;
        const keepFrom = state.keepFrom;
        const at = messages.findIndex((message) => options.projection.origin(message)?.sourceEntryIds.includes(keepFrom));
        return [head, ...(at < 0 ? [] : messages.slice(at))];
      },
    },
    get fill() {
      return observedTokens / window;
    },
    observe(inputTokens) {
      const sample = pending;
      pending = undefined;
      // Missing/invalid usage must not make a large new result appear measured and cheap.
      if (!sample || sample.signal.aborted || !positiveInteger(inputTokens)) return;
      observedTokens = inputTokens;
      measuredBytes = sample.bytes;
      measuredTools = sample.tools;
      // Calibrate text estimates from the actual admitted request; a floor for gateways which rewrite input.
      density = Math.min(1, Math.max(0.125, inputTokens / Math.max(1, sample.bytes)));
    },
    async guard(context) {
      let messages = context.messages;
      let size = await estimate(context, messages);
      if (idle || window - size.tokens <= options.settings.reserveTokens) {
        idle = false;
        const keep = Math.floor((window * options.settings.recentPercent) / 100);
        const cut = boundary(messages, context.projection ?? options.projection, keep, density, !!state);
        if (cut) {
          const text = (await options.summarize(messages.slice(0, cut.index), context.signal)).trim();
          if (text) {
            state = { summary: text, keepFrom: cut.entryId, at: options.now() };
            await options.compacted(state);
            const head = summaryMessage()!;
            messages = [{ role: "user", content: head.role === "user" ? head.content : "" } as ModelMessage, ...messages.slice(cut.index)];
            // What was measured no longer describes the request.
            observedTokens = 0;
            measuredBytes = 0;
            measuredTools = new Map();
            size = await estimate(context, messages);
          }
        }
      }
      // A request past the window fails at the provider anyway.
      if (size.tokens >= window)
        throw taskError(TASK_ERRORS.task_worker_budget_exceeded, { detail: `${size.textBytes} bytes ~${size.tokens}/${window} tokens` });
      pending = { bytes: size.textBytes, tools: size.tools, signal: context.signal };
      return messages;
    },
  };
}

/**
 * Where the kept messages start: the earliest stored message (never a tool result, which stays with its call) whose tail
 * fits `keep` tokens, and no later than the last assistant message, so the last whole step stays. Undefined when nothing
 * older than that is left to summarize.
 */
function boundary(
  messages: readonly ModelMessage[],
  projection: AgentRequestProjection | undefined,
  keep: number,
  density: number,
  summarized: boolean,
): { index: number; entryId: string } | undefined {
  const lastAssistant = messages.map((message) => message.role).lastIndexOf("assistant");
  const latest = lastAssistant < 0 ? messages.length - 1 : lastAssistant;
  let tail = 0;
  for (let index = messages.length - 1; index > latest; index--) tail += estimateContextMessage(messages[index]!) * density;
  let found: { index: number; entryId: string } | undefined;
  // The first message is the previous summary when there is one: something besides it must be older.
  const first = summarized ? 2 : 1;
  for (let index = latest; index >= first; index--) {
    tail += estimateContextMessage(messages[index]!) * density;
    if (found && tail > keep) break;
    const entryId = messages[index]!.role === "tool" ? undefined : projection?.origin(messages[index]!)?.sourceEntryIds[0];
    if (entryId) found = { index, entryId };
  }
  return found;
}

/** Whether a resumed session has idled long enough, and is full enough, to be compacted before it carries on. */
export function idleDue(
  record: { readonly followUp?: string; readonly ranAt?: number; readonly contextFill?: number },
  settings: CompactionSettings,
  now: number,
): boolean {
  if (record.followUp === undefined || settings.idleMinutes <= 0 || record.ranAt === undefined) return false;
  return now - record.ranAt >= settings.idleMinutes * 60_000 && (record.contextFill ?? 0) * 100 >= settings.idlePercent;
}

const LESSONS_MARK = "【经验】";
const HANDOFF_MARK = "【交接】";
const UNCHANGED = "无变化";

/** The summary request: the older history as text, the bot's lessons, and what to write. */
export function compactionRequest(older: readonly ModelMessage[], lessons: string, merge: boolean): { system: string; prompt: string } {
  const history = older
    .map((message) => transcriptText(message, Number.POSITIVE_INFINITY))
    .filter(Boolean)
    .join("\n\n");
  return {
    system: "你在给一个还没做完的后台任务写交接。较早的经过要从上下文里省去，之后只靠这份交接和最近的几步接着做。",
    prompt: [
      `较早的经过：\n${history}`,
      `现在的经验：\n${lessons.trim() || "（还没有）"}`,
      `按下面两节输出，不要别的内容：\n${HANDOFF_MARK}目标和仍然有效的全部要求（包括中途补充的）、已经做成并核实的、关键事实和依据、用到的文件、地址和现场状态、试过无效的做法、剩下的步骤。不写密码、cookie、token 或验证码，只写它们存在哪里。\n${LESSONS_MARK}这段经过里摸清的、以后做事还用得上的做法（环境、入口、有效做法、要避开的坑），和现在的经验合成一份整段写出；只写怎么做事，不写人和对话内容，不记凭据。${merge ? "现在的经验太长，合并重复的、删掉过时的。" : ""}没有要改的就只写「${UNCHANGED}」。`,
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

/** Meter reusable text separately from native media; never alter the actual request. */
function workerTextMessages(messages: readonly ModelMessage[]): readonly ModelMessage[] {
  return messages.map((message) =>
    message.role !== "tool"
      ? message
      : {
          ...message,
          content: message.content.map((part) =>
            part.type !== "tool-result" || part.output.type !== "content"
              ? part
              : {
                  ...part,
                  output: { ...part.output, value: part.output.value.filter((item) => item.type === "text") },
                },
          ),
        },
  );
}
