import type { LanguageModelV3Content, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { LanguageModelMiddleware } from "ai";

import { jsonEscape, pendingTail } from "./masker.js";
import type { Privacy } from "./privacy.js";

/** Keys whose strings are no text of the conversation: ids, names, media and provider data. */
const KEPT_KEYS = new Set(["type", "role", "toolCallId", "toolName", "mediaType", "data", "providerOptions", "providerExecuted", "approvalId", "filename"]);

type DeltaPart = Extract<LanguageModelV3StreamPart, { type: "text-delta" | "reasoning-delta" | "tool-input-delta" }>;

/**
 * Masks what a model call sends and unmasks what it answers (magpie's gateway, here around every model the registry
 * resolves). The conversation itself keeps the real values: Core stores the unmasked answer, and every request masks
 * the whole of it again, the same values to the same placeholders.
 */
export function privacyMiddleware(privacy: () => Privacy | undefined): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    async transformParams({ params }) {
      const current = privacy();
      if (!current?.active) return params;
      return { ...params, prompt: await maskPrompt(current, params.prompt) };
    },
    async wrapGenerate({ doGenerate }) {
      const result = await doGenerate();
      const current = privacy();
      if (!current) return result;
      return { ...result, content: result.content.map((part) => unmaskContent(current, part)) };
    },
    async wrapStream({ doStream }) {
      const result = await doStream();
      const current = privacy();
      if (!current) return result;
      return { ...result, stream: result.stream.pipeThrough(unmaskStream(current)) };
    },
  };
}

async function maskPrompt(privacy: Privacy, prompt: LanguageModelV3Prompt): Promise<LanguageModelV3Prompt> {
  const texts: string[] = [];
  collect(prompt, texts);
  if (!texts.length) return prompt;
  const masked = await privacy.maskAll(texts);
  let next = 0;
  return rebuild(prompt, () => masked[next++]!) as LanguageModelV3Prompt;
}

function collect(value: unknown, into: string[]): void {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) for (const item of value) collect(item, into);
  else if (isPlain(value)) for (const [key, item] of Object.entries(value)) if (!KEPT_KEYS.has(key)) collect(item, into);
}

/** `value` with its strings replaced in `collect`'s order. */
function rebuild(value: unknown, take: () => string): unknown {
  if (typeof value === "string") return take();
  if (Array.isArray(value)) return value.map((item) => rebuild(item, take));
  if (isPlain(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, KEPT_KEYS.has(key) ? item : rebuild(item, take)]));
  return value;
}

function isPlain(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function unmaskContent(privacy: Privacy, part: LanguageModelV3Content): LanguageModelV3Content {
  switch (part.type) {
    case "text":
    case "reasoning":
      return { ...part, text: privacy.masker.unmask(part.text) };
    case "tool-call":
      return { ...part, input: privacy.masker.unmask(part.input, jsonEscape) };
    default:
      return part;
  }
}

/**
 * Puts values back piece by piece. A placeholder split between two deltas of the same text (`{{API_` then
 * `KEY_k3v9x2mq}}`) is held back until it is whole; nothing is added or dropped.
 */
function unmaskStream(privacy: Privacy): TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart> {
  const held = new Map<string, { part: DeltaPart; text: string }>();
  const escapeFor = (part: LanguageModelV3StreamPart) => (part.type === "tool-input-delta" ? jsonEscape : undefined);
  const release = (id: string, controller: TransformStreamDefaultController<LanguageModelV3StreamPart>) => {
    const pending = held.get(id);
    if (!pending) return;
    held.delete(id);
    if (pending.text) controller.enqueue({ ...pending.part, delta: privacy.masker.unmask(pending.text, escapeFor(pending.part)) });
  };
  return new TransformStream({
    transform(part, controller) {
      switch (part.type) {
        case "text-delta":
        case "reasoning-delta":
        case "tool-input-delta": {
          const text = (held.get(part.id)?.text ?? "") + part.delta;
          const keep = pendingTail(text);
          const ready = text.slice(0, text.length - keep);
          if (keep) held.set(part.id, { part, text: text.slice(text.length - keep) });
          else held.delete(part.id);
          if (ready) controller.enqueue({ ...part, delta: privacy.masker.unmask(ready, escapeFor(part)) });
          return;
        }
        case "text-end":
        case "reasoning-end":
        case "tool-input-end":
          release(part.id, controller);
          controller.enqueue(part);
          return;
        case "tool-call":
          controller.enqueue({ ...part, input: privacy.masker.unmask(part.input, jsonEscape) });
          return;
        case "finish":
          for (const id of [...held.keys()]) release(id, controller);
          controller.enqueue(part);
          return;
        default:
          controller.enqueue(part);
      }
    },
    flush(controller) {
      for (const id of [...held.keys()]) release(id, controller);
    },
  });
}
