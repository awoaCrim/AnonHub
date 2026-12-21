import { createDeepSeek, type DeepSeekLanguageModelOptions } from "@ai-sdk/deepseek";
import { AppError, logger, modelFetch } from "@yesimbot/foundation";
import { defaultSettingsMiddleware, wrapLanguageModel } from "ai";
import { type BaseProviderConfig, type ChatModelConfig, resolveThinkingLevel, type ThinkingLevel, type ThinkingLevelMap } from "koishi-plugin-yesimbot/kernel";

import { MODEL_PROVIDER_ERRORS } from "./errors.js";
import { leakedToolCallsMiddleware } from "./leaked-tool-calls.js";
import type { ModelProvider } from "./provider.js";
import { reasoningRoute, withReasoningOrigin } from "./reasoning-origin.js";
import { modelTransport, diagnosticObserver } from "./transport.js";

const DEEPSEEK_DEFAULT_THINKING_LEVELS: ThinkingLevelMap = { off: "off", low: "low", medium: "medium", high: "high" };

const log = logger("yesimbot.provider");

export type Config = BaseProviderConfig;

type DeepSeekReasoningEffort = NonNullable<DeepSeekLanguageModelOptions["reasoningEffort"]>;

interface DeepSeekThinkingResolution {
  readonly actualId: string;
  readonly clamped: boolean;
  readonly level: ThinkingLevel | undefined;
  readonly options: DeepSeekLanguageModelOptions;
  readonly requested: ThinkingLevel | undefined;
}

/** The model row's `thinkingLevel` decides; a row without one leaves DeepSeek's own default. */
export function resolveDeepSeekThinking(modelId: string, entry: ChatModelConfig): DeepSeekThinkingResolution {
  if (entry.thinkingLevel !== undefined) {
    const resolved = resolveThinkingLevel(
      {
        defaultMap: DEEPSEEK_DEFAULT_THINKING_LEVELS,
        isNativeValue: isDeepSeekReasoningEffort,
        reasoning: entry.reasoning,
        thinkingLevelMap: entry.thinkingLevelMap,
      },
      entry.thinkingLevel,
    );
    const options = resolved.level === "off" ? { thinking: { type: "disabled" as const } } : deepSeekEnabledOptions(resolved.native);
    if (options) {
      return { actualId: modelId, clamped: resolved.clamped, level: resolved.level, options, requested: entry.thinkingLevel };
    }
  }

  return { actualId: modelId, clamped: false, level: undefined, options: {}, requested: undefined };
}

/** The DeepSeek connection as Core registers it; a model it cannot map logs once per model. */
export function createDeepSeekProvider(config: Config): ModelProvider {
  const client = createDeepSeek({
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    fetch: modelTransport(modelFetch, config.id, diagnosticObserver(config.id)),
  });
  const warned = new Set<string>();
  return {
    id: config.id,
    capabilities: { chat: true, embedding: false },
    chatModels: () => config.chatModels,
    embeddingModels: () => [],
    chat: (modelId: string, modelConfig?: ChatModelConfig) => {
      const entry = modelConfig ?? config.chatModels.find((item) => item.id === modelId) ?? { id: modelId };
      const resolution = resolveDeepSeekThinking(modelId, entry);

      if (resolution.clamped && resolution.requested !== undefined && !warned.has(modelId)) {
        warned.add(modelId);
        log.warn("provider.thinking_level_clamped", {
          protocol: "deepseek",
          provider: config.id,
          model: modelId,
          requested: resolution.requested,
          level: resolution.level,
        });
      }

      return wrapLanguageModel({
        model: withReasoningOrigin(client.chat(resolution.actualId), config.id, "deepseek", reasoningRoute(config)),
        middleware: [
          leakedToolCallsMiddleware(config.id, modelId),
          defaultSettingsMiddleware({ settings: { providerOptions: { deepseek: resolution.options } } }),
        ],
      });
    },
    embedding: () => {
      throw new AppError(MODEL_PROVIDER_ERRORS.model_provider_embedding_unsupported, { effect: "none", detail: config.id });
    },
  };
}

function deepSeekEnabledOptions(native: string | undefined): DeepSeekLanguageModelOptions | undefined {
  return isDeepSeekReasoningEffort(native) ? { thinking: { type: "enabled" }, reasoningEffort: native } : undefined;
}

function isDeepSeekReasoningEffort(value: string | undefined): value is DeepSeekReasoningEffort {
  return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";
}
