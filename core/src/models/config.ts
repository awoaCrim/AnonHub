import { readFile } from "node:fs/promises";

import { writeFileAtomic, isRecord } from "@yesimbot/foundation";

import type { ImageModelConfig } from "./images.js";
import { THINKING_LEVELS, type ThinkingLevel, type ThinkingLevelMap } from "./thinking.js";

export const CHAT_MODEL_MODALITIES = ["text", "audio", "image", "video", "pdf"] as const;

let mutationTail: Promise<void> = Promise.resolve();

export type ChatModelModality = (typeof CHAT_MODEL_MODALITIES)[number];

type JsonObject = Record<string, unknown>;

export interface ChatModelConfig {
  id: string;
  name?: string;
  hidden?: boolean;
  toolCall?: boolean;
  reasoning?: boolean;
  thinkingLevel?: ThinkingLevel;
  thinkingLevelMap?: ThinkingLevelMap;
  limit?: { context: number; output: number };
  /** The model's window, in tokens, as the operator set it; it comes before `limit.context` from models.json. */
  contextWindow?: number;
  /** The most one answer may write, thinking included; absent: `DEFAULT_OUTPUT_TOKENS` in a conversation, the provider's own elsewhere. */
  maxOutputTokens?: number;
  /** Sampling settings sent with every request to this model; absent ones are the provider's own. */
  temperature?: number;
  topP?: number;
  topK?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  modalities?: { input?: ChatModelModality[]; output?: ChatModelModality[] };
  variants?: Record<string, unknown>;
}

/**
 * What one answer may write when its model's entry sets nothing: a conversation's output reserve and a set window's
 * output. Thinking counts as output, and the models in use think before they answer: 8192 cut answers off before they
 * were written (preview, 2026-12-03).
 */
export const DEFAULT_OUTPUT_TOKENS = 32768;

/** A chat model's window when neither its entry nor models.json gives one (user, 2026-12-08: 默认 200k). */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

/** The highest temperature a chat request may ask for. */
export const MAX_TEMPERATURE = 2;

/** The call settings of a chat model entry, as the AI SDK names them. */
export const CALL_SETTINGS = ["maxOutputTokens", "temperature", "topP", "topK", "frequencyPenalty", "presencePenalty"] as const;

export interface EmbeddingModelConfig {
  id: string;
  name?: string;
  hidden?: boolean;
  dimension?: number;
}

export interface BaseProviderConfig {
  id: string;
  apiKey: string;
  baseURL?: string;
  chatModels: ChatModelConfig[];
  embeddingModels?: EmbeddingModelConfig[];
  imageModels?: ImageModelConfig[];
}

export interface ModelServiceConfig {
  basePath: string;
  auxiliaryModel?: string;
  /** An explicit image-understanding role also declares image input when metadata is absent. */
  visionModel?: string;
  /** Explicit video opt-in applies to the selected primary model when metadata is absent. */
  chatModel?: string;
  imageModel?: string;
  imageEditModel?: string;
  videoInput?: boolean;
  logLevel?: number;
}

export interface ModelsConfigData {
  defaults: { chat?: string; embedding?: string };
  aliases: Record<string, string>;
  chat: Record<string, ChatModelOverride>;
  embedding: Record<string, EmbeddingModelOverride>;
}

interface ChatModelOverride extends Partial<Omit<ChatModelConfig, "id">> {
  name?: string;
  toolCall?: boolean;
  reasoning?: boolean;
  hidden?: boolean;
}

interface EmbeddingModelOverride extends Partial<Omit<EmbeddingModelConfig, "id">> {
  name?: string;
  hidden?: boolean;
}

interface ModelsConfigLoadResult {
  config: ModelsConfigData;
  warnings: string[];
}

export function isChatModelModality(value: string): value is ChatModelModality {
  return CHAT_MODEL_MODALITIES.some((modality) => modality === value);
}

export async function readModelsConfig(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

export function mutateModelsConfig(path: string, mutate: (value: unknown) => unknown | Promise<unknown>): Promise<void> {
  const task = mutationTail.then(async () => {
    const updated = await mutate(await readModelsConfig(path));
    await writeFileAtomic(path, `${JSON.stringify(updated, null, 2)}\n`);
  });
  mutationTail = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

export async function loadModelsConfig(filePath?: string): Promise<ModelsConfigLoadResult> {
  const empty = createEmptyModelsConfig();
  if (!filePath) return { config: empty, warnings: [] };

  let parsed: unknown;
  try {
    parsed = await readModelsConfig(filePath);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { config: empty, warnings: [] };
    return { config: empty, warnings: [`Failed to parse models.json at ${filePath}: ${error instanceof Error ? error.message : String(error)}`] };
  }

  if (!isRecord(parsed)) {
    return { config: empty, warnings: [`models.json root must be an object: ${filePath}`] };
  }

  const warnings: string[] = [];
  const defaultsSection = readObjectSection(parsed, "defaults", warnings);
  const aliasesSection = readObjectSection(parsed, "aliases", warnings);
  const chatSection = readObjectSection(parsed, "chat", warnings);
  const embeddingSection = readObjectSection(parsed, "embedding", warnings);
  const aliases: Record<string, string> = {};
  for (const [alias, target] of Object.entries(aliasesSection)) {
    const value = readString(target);
    if (!value) {
      warnings.push(`models.json alias "${alias}" must point to a non-empty string.`);
      continue;
    }
    aliases[alias] = value;
  }

  return {
    config: {
      defaults: { chat: readString(defaultsSection.chat), embedding: readString(defaultsSection.embedding) },
      aliases,
      chat: readChatOverrides(chatSection, warnings),
      embedding: readEmbeddingOverrides(embeddingSection, warnings),
    },
    warnings,
  };
}

export function createEmptyModelsConfig(): ModelsConfigData {
  return { defaults: {}, aliases: {}, chat: {}, embedding: {} };
}

function readObjectSection(root: JsonObject, key: keyof ModelsConfigData, warnings: string[]): JsonObject {
  const value = root[key];
  if (value === undefined) return {};
  if (!isRecord(value)) {
    warnings.push(`models.json field "${key}" must be an object.`);
    return {};
  }
  return value;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function readThinkingLevel(value: unknown, fullId: string, warnings: string[]): ThinkingLevel | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && THINKING_LEVELS.some((level) => level === value)) return value as ThinkingLevel;
  warnings.push(`models.json chat override for "${fullId}" thinkingLevel must be one of: ${THINKING_LEVELS.join(", ")}.`);
  return undefined;
}

function readThinkingLevelMap(value: unknown, fullId: string, warnings: string[]): ThinkingLevelMap | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    warnings.push(`models.json chat override for "${fullId}" thinkingLevelMap must be an object.`);
    return undefined;
  }

  const result: ThinkingLevelMap = {};
  for (const [level, native] of Object.entries(value)) {
    if (!THINKING_LEVELS.some((candidate) => candidate === level)) {
      warnings.push(`models.json chat override for "${fullId}" thinkingLevelMap has unknown level "${level}".`);
      continue;
    }
    if (native !== null && typeof native !== "string") {
      warnings.push(`models.json chat override for "${fullId}" thinkingLevelMap.${level} must be a string or null.`);
      continue;
    }
    result[level as ThinkingLevel] = native;
  }
  return result;
}

function readLimit(value: unknown, fullId: string, warnings: string[]): ChatModelConfig["limit"] {
  if (!isRecord(value)) {
    warnings.push(`models.json chat override for "${fullId}" limit must be an object.`);
    return undefined;
  }
  const context = value.context;
  const output = value.output;
  if (typeof context !== "number" || typeof output !== "number") {
    warnings.push(`models.json chat override for "${fullId}" limit must contain numeric context and output.`);
    return undefined;
  }
  return { context, output };
}

function readVariants(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? { ...value } : undefined;
}

function readModalityArray(
  value: unknown,
  fullId: string,
  direction: "input" | "output",
  warnings: string[],
): NonNullable<ChatModelConfig["modalities"]>["input"] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.every(isModelModality)) return [...value];
  warnings.push(`models.json chat override for "${fullId}" modalities.${direction} must be valid.`);
  return undefined;
}

function isModelModality(value: unknown): value is NonNullable<NonNullable<ChatModelConfig["modalities"]>["input"]>[number] {
  return typeof value === "string" && isChatModelModality(value);
}

function readModalities(value: unknown, fullId: string, warnings: string[]): ChatModelConfig["modalities"] {
  if (!isRecord(value)) {
    warnings.push(`models.json chat override for "${fullId}" modalities must be an object.`);
    return undefined;
  }
  const input = readModalityArray(value.input, fullId, "input", warnings);
  const output = readModalityArray(value.output, fullId, "output", warnings);
  return input || output ? { ...(input ? { input } : {}), ...(output ? { output } : {}) } : undefined;
}

function readChatOverrides(section: JsonObject, warnings: string[]): Record<string, ChatModelOverride> {
  const result: Record<string, ChatModelOverride> = {};
  for (const [fullId, value] of Object.entries(section)) {
    if (!isRecord(value)) {
      warnings.push(`models.json chat override for "${fullId}" must be an object.`);
      continue;
    }
    result[fullId] = {
      name: readString(value.name),
      toolCall: readBoolean(value.toolCall),
      reasoning: readBoolean(value.reasoning),
      thinkingLevel: readThinkingLevel(value.thinkingLevel, fullId, warnings),
      thinkingLevelMap: readThinkingLevelMap(value.thinkingLevelMap, fullId, warnings),
      hidden: readBoolean(value.hidden),
      limit: value.limit === undefined ? undefined : readLimit(value.limit, fullId, warnings),
      modalities: value.modalities === undefined ? undefined : readModalities(value.modalities, fullId, warnings),
      variants: readVariants(value.variants),
    };
  }
  return result;
}

function readEmbeddingOverrides(section: JsonObject, warnings: string[]): Record<string, EmbeddingModelOverride> {
  const result: Record<string, EmbeddingModelOverride> = {};
  for (const [fullId, value] of Object.entries(section)) {
    if (!isRecord(value)) {
      warnings.push(`models.json embedding override for "${fullId}" must be an object.`);
      continue;
    }
    result[fullId] = { name: readString(value.name), hidden: readBoolean(value.hidden) };
  }
  return result;
}

export type { ThinkingLevel, ThinkingLevelMap } from "./thinking.js";

export { THINKING_LEVELS } from "./thinking.js";
