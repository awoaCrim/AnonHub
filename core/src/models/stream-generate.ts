import type {
  LanguageModelV3Content,
  LanguageModelV3GenerateResult,
  LanguageModelV3Reasoning,
  LanguageModelV3StreamPart,
  LanguageModelV3Text,
  SharedV3Warning,
} from "@ai-sdk/provider";
import type { LanguageModelMiddleware } from "ai";

type Finish = Extract<LanguageModelV3StreamPart, { type: "finish" }>;

/**
 * A one-shot request sent as a streaming one and read back whole, so callers of `generateText` keep their code while
 * the provider sees `stream: true`. An error part fails the call with the provider's own error, as a one-shot request
 * would.
 */
export const generateByStream: LanguageModelMiddleware = {
  specificationVersion: "v3",
  wrapGenerate: async ({ doStream }): Promise<LanguageModelV3GenerateResult> => {
    const { stream, request, response } = await doStream();
    const content: LanguageModelV3Content[] = [];
    const blocks = new Map<string, LanguageModelV3Text | LanguageModelV3Reasoning>();
    let warnings: SharedV3Warning[] = [];
    let metadata: { id?: string; timestamp?: Date; modelId?: string } = {};
    let finish: Finish | undefined;
    const block = (type: "text" | "reasoning", id: string): LanguageModelV3Text | LanguageModelV3Reasoning => {
      const key = `${type}:${id}`;
      const found = blocks.get(key);
      if (found) return found;
      const added = { type, text: "" };
      blocks.set(key, added);
      content.push(added);
      return added;
    };
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value: part } = await reader.read();
        if (done) break;
        switch (part.type) {
          case "text-start":
          case "text-delta":
          case "text-end":
          case "reasoning-start":
          case "reasoning-delta":
          case "reasoning-end": {
            const found = block(part.type.startsWith("text") ? "text" : "reasoning", part.id);
            if (part.type === "text-delta" || part.type === "reasoning-delta") found.text += part.delta;
            if (part.providerMetadata) found.providerMetadata = part.providerMetadata;
            break;
          }
          case "tool-call":
          case "tool-result":
          case "tool-approval-request":
          case "file":
          case "source":
            content.push(part);
            break;
          case "stream-start":
            warnings = part.warnings;
            break;
          case "response-metadata": {
            const { type: _type, ...rest } = part;
            metadata = rest;
            break;
          }
          case "finish":
            finish = part;
            break;
          case "error":
            throw part.error;
        }
      }
    } finally {
      reader.releaseLock();
    }
    return {
      content,
      finishReason: finish?.finishReason ?? { unified: "other", raw: undefined },
      usage: finish?.usage ?? {
        inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      },
      ...(finish?.providerMetadata ? { providerMetadata: finish.providerMetadata } : {}),
      ...(request ? { request } : {}),
      response: { ...metadata, ...(response?.headers ? { headers: response.headers } : {}) },
      warnings,
    };
  },
};
