import type { LanguageModelV3, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { MockLanguageModelV3 as BaseMock } from "ai/test";

/**
 * A scripted test model on a 子 bot's pi engine, where the model calls most tools from a code mode script: a call it
 * makes to a tool the request does not offer becomes a `codemode` call of a script that calls that tool and returns
 * its value. Calls of offered tools (`task_report`, `codemode`) pass unchanged.
 */
export function viaCodeMode<T extends LanguageModelV3>(model: T): T {
  const doStream = model.doStream.bind(model);
  return Object.assign(model, {
    doStream: async (options: Parameters<T["doStream"]>[0]) => {
      const offered = new Set((options.tools ?? []).map((tool) => tool.name));
      const result = await doStream(options);
      if (!offered.has("codemode")) return result;
      const moved = new Set<string>();
      const stream = result.stream.pipeThrough(
        new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform(part, controller) {
            if (part.type === "tool-input-start" && !offered.has(part.toolName)) return void moved.add(part.id);
            if ((part.type === "tool-input-delta" || part.type === "tool-input-end") && moved.has(part.id)) return;
            if (part.type === "tool-call" && !offered.has(part.toolName)) {
              const code = `return await tools[${JSON.stringify(part.toolName)}](${part.input || "{}"});`;
              return controller.enqueue({ ...part, toolName: "codemode", input: JSON.stringify({ code }) });
            }
            controller.enqueue(part);
          },
        }),
      );
      return { ...result, stream };
    },
  });
}

/**
 * Every tool a request lets the model use: those it may call itself, and those its code mode scripts call (listed in the
 * system prompt's `codemode` section).
 */
export function callableTools(options: { tools?: readonly { name: string }[]; prompt: readonly { role: string; content: unknown }[] }): string[] {
  const system = options.prompt.flatMap((message) => (message.role === "system" && typeof message.content === "string" ? [message.content] : [])).join("\n");
  const named =
    /Tools scripts can call: ([^\n]*)/
      .exec(system)?.[1]
      ?.split(",")
      .map((name) => name.trim())
      .filter(Boolean) ?? [];
  // The rest are declared in full, each under a heading of its name.
  const scripted = [...[...system.matchAll(/^### `([^`]+)`/gm)].map((match) => match[1]!), ...named];
  return [...(options.tools ?? []).map((tool) => tool.name).filter((name) => name !== "codemode"), ...scripted];
}

/** `ai/test`'s mock model, as a 子 bot's tests script it: calls of tools behind code mode become scripts (`viaCodeMode`). */
export class MockLanguageModelV3 extends BaseMock {
  constructor(...args: ConstructorParameters<typeof BaseMock>) {
    super(...args);
    viaCodeMode(this);
  }
}
