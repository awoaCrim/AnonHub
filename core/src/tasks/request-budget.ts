import type { AgentModelRequestGuard } from "@yesimbot/agent-runtime";
import type { ModelMessage } from "ai";

import { estimateContextBase, estimateContextMessage } from "../runtimes/context-budget.js";
import { contextCostTokens, measureContextMessages } from "../runtimes/context-estimator.js";
import { shortenedCount, shortenToolResults, toolResultCount } from "../runtimes/shortened-results.js";
import { TASK_ERRORS, taskError } from "./errors.js";

/** Fallback model window, in tokens. It is not a serialized request byte limit. */
export const DEFAULT_WORKER_CONTEXT_TOKENS = 128 * 1024;

/** The task compaction threshold when `session.taskContext.triggerTokens` is unset, like the conversation's. */
export const DEFAULT_TASK_CONTEXT_TRIGGER = 100000;

/** Independent resource guard for accumulated text; native image bytes are excluded. */
export const WORKER_REQUEST_TEXT_BYTES = 1024 * 1024;
/** Share of the text guard from which older tool results are shortened whatever the tokens. */
const TEXT_COMPACT_FROM = 0.5;

export interface WorkerModelLimit {
  readonly context: number;
  readonly output: number;
}

export interface WorkerBudgetPressure {
  readonly reason: "context_tokens" | "serialized_text";
  readonly textBytes: number;
  readonly estimatedTokens: number;
  readonly inputTokenLimit: number;
}

/** Reserve room for the final report and provider framing within the selected model's window. */
export function workerInputTokenLimit(limit?: WorkerModelLimit): number {
  const context = positiveInteger(limit?.context) ? limit.context : DEFAULT_WORKER_CONTEXT_TOKENS;
  const output = Math.min(positiveInteger(limit?.output) ? limit.output : 8192, 8192, Math.floor(context / 4));
  return Math.max(1, context - output - Math.ceil(context * 0.1));
}

/**
 * A worker's requests against the task compaction threshold `trigger` (`session.taskContext.triggerTokens`): once the
 * actual input reaches it, older tool results are shortened; when that still leaves the request at the threshold, the
 * worker must write a checkpoint and carries on from it with a fresh request. Neither steps nor the context end a task.
 * The threshold never comes closer than 90% of the model's input room.
 */
export function workerRequestBudget(
  limit?: WorkerModelLimit,
  trigger = DEFAULT_TASK_CONTEXT_TRIGGER,
): {
  guard: AgentModelRequestGuard;
  observe: (inputTokens: number | undefined) => void;
  readonly finalizing: WorkerBudgetPressure | undefined;
  /** The latest request's input against the compaction threshold: 1 is where the worker must checkpoint. */
  readonly fill: number;
} {
  const inputTokenLimit = workerInputTokenLimit(limit);
  const threshold = Math.max(1, Math.min(trigger, Math.floor(inputTokenLimit * 0.9)));
  let density = 0.25;
  let observedTokens = 0;
  let measuredBytes = 0;
  let measuredTools: ReadonlyMap<string, number> = new Map();
  let pending: { bytes: number; tools: ReadonlyMap<string, number>; signal: AbortSignal } | undefined;
  let finalizing: WorkerBudgetPressure | undefined;
  // How many of the oldest tool results requests show shortened (`shortenedCount`).
  let shortened = 0;
  return {
    get finalizing() {
      return finalizing;
    },
    get fill() {
      return observedTokens / threshold;
    },
    observe(inputTokens) {
      const sample = pending;
      pending = undefined;
      // Missing/invalid usage must not make a large new result appear measured and cheap.
      if (!sample || sample.signal.aborted || !positiveInteger(inputTokens)) return;
      observedTokens = inputTokens;
      measuredBytes = sample.bytes;
      measuredTools = sample.tools;
      // Calibrate text estimates from the actual admitted request. Keep a floor for
      // gateways which rewrite input; the separate byte cap still bounds that traffic.
      density = Math.min(1, Math.max(0.125, inputTokens / Math.max(1, sample.bytes)));
    },
    async guard(context) {
      const base = await estimateContextBase(context);
      const size = (messages: readonly ModelMessage[]) => {
        const measured = measureContextMessages(workerTextMessages(messages), measuredTools);
        const textBytes = base + messages.reduce((sum, message) => sum + estimateContextMessage(message), 0);
        // New, unmeasured tool text keeps the same conservative floor as chat context.
        // Native media is not tokenized as base64; actual usage remains authoritative.
        return { measured, textBytes, textTokens: contextCostTokens({ bytes: textBytes, unmeasuredToolBytes: measured.unmeasuredToolBytes }, density) };
      };
      const shorten = (count: number) => shortenToolResults(context.messages, count, { record: "任务记录" });
      let messages = shorten(shortened);
      let current = size(messages);
      // Carry the last actual usage (including native media) and estimate only
      // additional text. Image costs must not inflate all subsequent text density.
      let estimatedTokens = Math.ceil(observedTokens > 0 ? observedTokens + Math.max(0, current.textTokens - measuredBytes * density) : current.textTokens);
      if (estimatedTokens >= threshold || current.textBytes >= WORKER_REQUEST_TEXT_BYTES * TEXT_COMPACT_FROM) {
        const next = shortenedCount(shortened, toolResultCount(context.messages));
        const compacted = next > shortened ? shorten(next) : messages;
        if (compacted !== messages) {
          const smaller = size(compacted);
          // What was shortened leaves the request; the rest of the last measured usage stays.
          estimatedTokens = Math.ceil(Math.max(smaller.textTokens, estimatedTokens - Math.max(0, current.textTokens - smaller.textTokens)));
          shortened = next;
          messages = compacted;
          current = smaller;
        }
      }
      const { measured, textBytes } = current;
      const pressure: WorkerBudgetPressure = {
        reason: textBytes > WORKER_REQUEST_TEXT_BYTES * 0.85 ? "serialized_text" : "context_tokens",
        textBytes,
        estimatedTokens,
        inputTokenLimit,
      };
      if (textBytes > WORKER_REQUEST_TEXT_BYTES || estimatedTokens > inputTokenLimit) {
        finalizing = pressure;
        throw taskError(TASK_ERRORS.task_worker_budget_exceeded, {
          detail: `${pressure.reason} ${pressure.textBytes} bytes ~${pressure.estimatedTokens}/${pressure.inputTokenLimit} tokens`,
        });
      }
      pending = { bytes: textBytes, tools: measured.toolResults, signal: context.signal };
      // Still at the threshold after shortening, the worker must write its checkpoint, the way a chat compacts itself:
      // offered a way out instead, workers took the narrowed tools for lost ones and reported they could not go on.
      if (finalizing || textBytes >= WORKER_REQUEST_TEXT_BYTES * 0.85 || estimatedTokens >= threshold) {
        finalizing ??= pressure;
        return {
          messages: [
            ...messages,
            {
              role: "user",
              content:
                "（执行提示，不是新的要求）这个会话快满了，先调用 task_checkpoint 写下进展；这次摸清的、以后做事还用得上的经验一并写进 memory。写完会接着做，所有工具照常可用，只是较早的经过不再出现在请求里。",
            },
          ],
          activeTools: ["task_checkpoint"],
          toolChoice: "required",
        };
      }
      return messages;
    },
  };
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
