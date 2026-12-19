import type { AgentModelRequestContext, AgentRequestOrigin } from "@yesimbot/agent-runtime";
import { AppError } from "@yesimbot/foundation";
import { asSchema, type ModelMessage, type ToolSet } from "ai";

import type { MagicContextConfig } from "../config.js";
import { DEFAULT_OUTPUT_TOKENS } from "../models/config.js";
import { RUNTIME_ERRORS } from "./errors.js";

/** Default `session.magicContext.triggerTokens`: actual main-model input that starts summaries while the main bot runs. */
export const CONTEXT_TRIGGER_TOKENS = 250_000;

/** Input capacity as a multiple of the trigger when no model limit is known: ordinary summaries fire before emergency. */
export const DERIVED_INPUT_CAPACITY_FACTOR = 1.25;

export type ContextBudgetOptions = Partial<Pick<MagicContextConfig, "triggerTokens">>;

export interface ContextBudget {
  readonly contextWindow: number;
  readonly outputTokens: number;
  readonly marginTokens: number;
  readonly inputTokens: number;
}

export interface RequestUnit {
  readonly indices: number[];
  mandatory: boolean;
  kind: AgentRequestOrigin["kind"];
  timestamp: number;
  readonly blockIds: Set<string>;
  readonly sourceEntryIds: Set<string>;
}

/**
 * `maxOutput` is the model entry's own setting; it comes before the model's known limit and the default. A configured
 * trigger is the only length: capacity is derived from it whatever the model's window. Without one, a known model
 * window is the capacity, else the default trigger's.
 */
export function resolveContextBudget(config: ContextBudgetOptions, modelLimit?: { context: number; output: number }, maxOutput?: number): ContextBudget {
  const limit = config.triggerTokens === undefined ? modelLimit : undefined;
  if (limit) {
    positiveInteger(limit.context);
    positiveInteger(limit.output);
  }
  if (maxOutput !== undefined) positiveInteger(maxOutput);
  const wanted = maxOutput ?? limit?.output ?? DEFAULT_OUTPUT_TOKENS;
  const contextWindow = limit ? limit.context : derivedContextWindow(config.triggerTokens ?? CONTEXT_TRIGGER_TOKENS, wanted);
  positiveInteger(contextWindow);
  // What a request may write (thinking included): up to half a known window; a derived window was sized to hold it.
  const outputTokens = limit ? Math.min(wanted, Math.floor(contextWindow / 2)) : wanted;
  const marginTokens = Math.max(1024, Math.ceil(contextWindow * 0.1));
  const inputTokens = contextWindow - outputTokens - marginTokens;
  positiveInteger(inputTokens);
  return { contextWindow, outputTokens, marginTokens, inputTokens };
}

/**
 * Smallest window whose input capacity (window - output reserve - margin) reaches
 * `ceil(1.25 * trigger)`. Both closed-form bounds below are lower bounds of the answer (the margin
 * is at least 1024 and at least 10% of the window), so the final loop only closes a rounding gap.
 */
export function derivedContextWindow(triggerTokens: number, outputTokens = DEFAULT_OUTPUT_TOKENS): number {
  positiveInteger(triggerTokens);
  const input = Math.ceil(triggerTokens * DERIVED_INPUT_CAPACITY_FACTOR);
  let window = Math.max(input + outputTokens + 1024, Math.ceil((input + outputTokens) / 0.9));
  while (window - outputTokens - windowMargin(window) < input) window += 1;
  return window;
}

/** UTF-8/framing estimate, not provider tokenization. Media payload bytes are never counted as text. */
export function estimateContextValue(value: unknown): number {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return 0;
  if (value === null) return 4;
  if (typeof value === "string") return Buffer.byteLength(JSON.stringify(value), "utf8");
  if (typeof value === "number" || typeof value === "boolean") return String(value).length;
  if (Array.isArray(value)) return 2 + value.reduce((sum, entry) => sum + estimateContextValue(entry) + 1, 0);
  if (typeof value !== "object") throw new AppError(RUNTIME_ERRORS.context_budget_media_unsupported, { effect: "none" });
  const record = value as Record<string, unknown>;
  const media = typeof record.type === "string" && ["image", "file", "image-data", "image-url", "file-data", "file-url", "media"].includes(record.type);
  if (media) {
    // Media payloads are provider-specific and must not be treated as UTF-8 text or
    // rejected because no local token estimate is available. Count only framing and
    // non-payload metadata; the provider remains authoritative for actual usage.
    return (
      64 +
      Object.entries(record).reduce(
        (sum, [key, entry]) => (["image", "file", "data", "url"].includes(key) ? sum : sum + estimateContextValue(key) + estimateContextValue(entry) + 2),
        0,
      )
    );
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) throw new AppError(RUNTIME_ERRORS.context_budget_media_unsupported, { effect: "none" });
  if (value instanceof URL) return estimateContextValue(value.href);
  return 2 + Object.entries(record).reduce((sum, [key, entry]) => sum + estimateContextValue(key) + estimateContextValue(entry) + 2, 0);
}

export function estimateContextMessage(message: ModelMessage): number {
  return 32 + estimateContextValue(message);
}

export async function estimateContextBase(context: Pick<AgentModelRequestContext, "system" | "tools" | "toolChoice">): Promise<number> {
  const tools = await contextToolDefinitions(context.tools);
  return 128 + estimateContextValue(context.system) + estimateContextValue(tools) + estimateContextValue(context.toolChoice);
}

export function requestUnits(messages: readonly { readonly content: unknown }[], origins: readonly (AgentRequestOrigin | undefined)[]): RequestUnit[] {
  const parents = messages.map((_, index) => index);
  const find = (index: number): number => {
    while (parents[index] !== index) index = parents[index]!;
    return index;
  };
  const union = (a: number, b: number) => {
    parents[find(b)] = find(a);
  };
  const sourceGroups = new Map<string, number>();
  origins.forEach((origin, index) => {
    if (!origin || origin.kind === "loaded") return;
    for (const id of origin.sourceEntryIds) {
      const previous = sourceGroups.get(id);
      if (previous === undefined) sourceGroups.set(id, index);
      else union(previous, index);
    }
  });
  const calls = new Map<string, number[]>();
  const results = new Map<string, number[]>();
  messages.forEach((message, index) => {
    if (!Array.isArray(message.content)) return;
    for (const part of message.content) {
      if (part.type !== "tool-call" && part.type !== "tool-result") continue;
      const map = part.type === "tool-call" ? calls : results;
      const indices = map.get(part.toolCallId) ?? [];
      indices.push(index);
      map.set(part.toolCallId, indices);
    }
  });
  const unresolved = new Set<number>();
  for (const id of new Set([...calls.keys(), ...results.keys()])) {
    const call = calls.get(id) ?? [];
    const result = results.get(id) ?? [];
    const all = [...call, ...result];
    if (call.length !== 1 || result.length !== 1) for (const index of all) unresolved.add(index);
    for (const index of all.slice(1)) union(all[0]!, index);
  }
  const byRoot = new Map<number, RequestUnit>();
  messages.forEach((_, index) => {
    const origin = origins[index];
    const mandatory = !origin || !["history", "summary", "loaded"].includes(origin.kind) || unresolved.has(index);
    const root = find(index);
    const unit = byRoot.get(root) ?? {
      indices: [],
      mandatory: false,
      kind: origin?.kind ?? "mandatory",
      timestamp: origin?.timestamp ?? 0,
      blockIds: new Set<string>(),
      sourceEntryIds: new Set<string>(),
    };
    unit.indices.push(index);
    unit.mandatory ||= mandatory;
    if (origin && rank(origin.kind) > rank(unit.kind)) unit.kind = origin.kind;
    unit.timestamp = Math.min(unit.timestamp, origin?.timestamp ?? unit.timestamp);
    if (origin?.blockId) unit.blockIds.add(origin.blockId);
    for (const id of origin?.sourceEntryIds ?? []) unit.sourceEntryIds.add(id);
    byRoot.set(root, unit);
  });
  return [...byRoot.values()];
}

async function contextToolDefinitions(tools: ToolSet): Promise<unknown[]> {
  return Promise.all(
    Object.entries(tools).map(async ([name, tool]) => ({
      name,
      description: tool.description,
      type: tool.type,
      ...("id" in tool ? { id: tool.id } : {}),
      ...("args" in tool ? { args: tool.args } : {}),
      parameters: await asSchema(tool.inputSchema).jsonSchema,
    })),
  );
}

function rank(kind: AgentRequestOrigin["kind"]): number {
  switch (kind) {
    case "loaded":
      return 0;
    case "history":
      return 1;
    case "summary":
      return 2;
    default:
      return 3;
  }
}

function windowMargin(contextWindow: number): number {
  return Math.max(1024, Math.ceil(contextWindow * 0.1));
}

function positiveInteger(value: number, maximum = Number.MAX_SAFE_INTEGER): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new AppError(RUNTIME_ERRORS.context_budget_invalid, { effect: "none" });
}
