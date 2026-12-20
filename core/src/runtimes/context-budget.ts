import type { AgentModelRequestContext, AgentRequestOrigin } from "@yesimbot/agent-runtime";
import { AppError } from "@yesimbot/foundation";
import { asSchema, type ModelMessage, type ToolSet } from "ai";

import { RUNTIME_ERRORS } from "./errors.js";

/** Default `session.magicContext.triggerTokens`: actual main-model input that starts summaries while the main bot runs. */
export const CONTEXT_TRIGGER_TOKENS = 250_000;

export interface RequestUnit {
  readonly indices: number[];
  mandatory: boolean;
  kind: AgentRequestOrigin["kind"];
  timestamp: number;
  readonly blockIds: Set<string>;
  readonly sourceEntryIds: Set<string>;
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
