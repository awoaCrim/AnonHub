import type { LanguageModelV3, LanguageModelV3FinishReason, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { describe, expect, it } from "vitest";

import { createAgent } from "../src/agent.js";
import { AgentEntry } from "../src/entry.js";
import { AgentBusyError, AgentJoinClosedError } from "../src/errors.js";
import { createUserMessage } from "../src/message.js";
import { AgentStorage } from "../src/storage.js";

function createBlockingModel() {
  const finishReason = "stop" as unknown as LanguageModelV3FinishReason;
  return {
    specificationVersion: "v3",
    provider: "mock-provider",
    modelId: "mock-model",
    supportedUrls: {},
    async doGenerate() {
      throw new Error("not implemented");
    },
    async doStream() {
      return {
        stream: new ReadableStream<LanguageModelV3StreamPart>({
          async start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "text_1" });
            await Promise.resolve();
            controller.enqueue({ type: "text-delta", id: "text_1", delta: "ok" });
            controller.enqueue({ type: "text-end", id: "text_1" });
            controller.enqueue({
              type: "finish",
              finishReason,
              usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
            } as LanguageModelV3StreamPart);
            controller.close();
          },
        }),
      };
    },
  } as unknown as LanguageModelV3;
}

function createDeferredStorage() {
  let releaseAppend: (() => void) | undefined;
  const appended: AgentEntry[] = [];
  let pending: Promise<void> | undefined;

  const storage: AgentStorage = {
    append: async (...entries) => {
      appended.push(...entries);
      if (!pending) {
        pending = new Promise<void>((resolve) => {
          releaseAppend = resolve;
        });
      }
      await pending;
    },
    read: async () => [...appended],
    clear: async () => {
      appended.length = 0;
    },
  };

  return {
    storage,
    appended,
    release() {
      releaseAppend?.();
    },
  };
}

describe("busy behavior", () => {
  it("rejects when ifBusy is reject", () => {
    const agent = createAgent({ model: createBlockingModel() });
    agent.send(createUserMessage("first"));

    expect(() => agent.send(createUserMessage("second"), { ifBusy: "reject" })).toThrow(AgentBusyError);
  });

  it("keeps joined messages clean while retaining them in the active turn result", async () => {
    const agent = createAgent({ model: createBlockingModel() });

    const joinedMessage = createUserMessage("joined");

    agent.send(joinedMessage, { ifBusy: "join" });
    await agent.wait();

    const entries = await agent.storage.read();
    const messages = entries.filter((entry) => entry.type === "message");
    const persistedJoined = messages.find((entry) => entry.data.role === "user" && entry.data.content === "joined");

    expect("turnId" in joinedMessage).toBe(false);
    expect("meta" in joinedMessage).toBe(false);
    expect(persistedJoined).toBeDefined();
    expect("turnId" in persistedJoined!.data).toBe(false);
    expect("meta" in persistedJoined!.data).toBe(false);
    expect(messages.map((entry) => entry.data)).toEqual(expect.arrayContaining([joinedMessage]));
  });

  it("refuses a join once the active turn took its last inputs, storing nothing, so the caller decides", async () => {
    const model = createBlockingModel();
    const prompts: unknown[] = [];
    const doStream = model.doStream.bind(model);
    model.doStream = async (options) => {
      prompts.push(options.prompt);
      return doStream(options);
    };
    let late: { turnId: string; refused: unknown } | undefined;
    const agent = createAgent({
      model,
      plugins: [
        {
          name: "late-join",
          init: ({ channel }) => {
            channel.subscribe("internal", (event) => {
              if (event.type !== "turn.done" || late) return;
              const message = createUserMessage("LATE");
              let refused: unknown;
              try {
                agent.send(message, { ifBusy: "join" });
              } catch (cause) {
                refused = cause;
              }
              late = { refused, turnId: agent.send(message) };
            });
          },
        },
      ],
    });
    const firstTurnId = agent.send(createUserMessage("FIRST"));
    await agent.wait();

    expect(late?.refused).toBeInstanceOf(AgentJoinClosedError);
    expect(late?.turnId).not.toBe(firstTurnId);
    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1]).split("LATE")).toHaveLength(2);
  });

  it("defaults to defer with a new top-level turn", async () => {
    const agent = createAgent({ model: createBlockingModel() });
    const firstTurnId = agent.send(createUserMessage("first"));
    const secondTurnId = agent.send(createUserMessage("second"));

    expect(secondTurnId).not.toBe(firstTurnId);

    await agent.wait();
    expect(agent.isIdle()).toBe(true);
    expect(secondTurnId).not.toBe(firstTurnId);
  });

  it("does not duplicate joined persistence when storage append is slow", async () => {
    const deferredStorage = createDeferredStorage();
    const agent = createAgent({ model: createBlockingModel(), storage: deferredStorage.storage });
    agent.send(createUserMessage("first"));

    agent.send(createUserMessage("joined"), { ifBusy: "join" });
    for (let attempt = 0; attempt < 10 && deferredStorage.appended.length === 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(deferredStorage.appended.length).toBeGreaterThan(0);

    const joinedBeforeRelease = deferredStorage.appended.filter(
      (entry) => entry.type === "message" && entry.data.role === "user" && entry.data.content === "joined",
    );
    expect(joinedBeforeRelease.length).toBeLessThanOrEqual(1);

    deferredStorage.release();
    await agent.wait();
    expect(agent.isIdle()).toBe(true);

    const joinedAfterDone = (await agent.storage.read()).filter(
      (entry) => entry.type === "message" && entry.data.role === "user" && entry.data.content === "joined",
    );
    expect(joinedAfterDone).toHaveLength(1);
  });
});
