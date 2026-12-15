import type { AssistantModelMessage, SystemModelMessage, ToolModelMessage, UserModelMessage } from "@ai-sdk/provider-utils";
import { systemClock } from "@yesimbot/foundation";
import type { AssistantContent, LanguageModelUsage, ModelMessage, ToolContent, UserContent } from "ai";

import { createRandomId } from "./id.js";
import type { ModelMessageContext, PluginHost } from "./plugin.js";
import { ToolJournalNotice } from "./tool-journal.js";

/** Default time for callers that pass none; Core passes its own. */
const clock = systemClock();

export type AgentCustomMessage<T extends keyof AgentCustomMessages = keyof AgentCustomMessages> = AgentCustomMessages[T];

export type AgentCustomMessageType = {
  [K in AgentCustomMessageKey]: AgentCustomMessages[K] extends CustomMessageBase<K, unknown> ? K : never;
}[AgentCustomMessageKey];

export type AgentCustomMessageData<T extends AgentCustomMessageType> = AgentCustomMessages[T] extends CustomMessageBase<T, infer D> ? D : never;

export type AgentMessage = AgentUserMessage | AgentSystemMessage | AgentAssistantMessage | AgentToolMessage | AgentCustomMessage;

export type CreateMessageOptions = Partial<Pick<AgentMessageBase, "id" | "timestamp">>;

type AgentCustomMessageKey = Extract<keyof AgentCustomMessages, string>;

export interface AgentMessageBase {
  id: string;
  timestamp: number;
}

export interface CustomMessageBase<T extends string = string, D = unknown> extends AgentMessageBase {
  role: "custom";
  type: T;
  data: D;
}

export interface AgentCustomMessages {
  custom: CustomMessageBase<"custom", unknown>;
}

export interface AgentUserMessage extends AgentMessageBase, UserModelMessage {}

export interface AgentSystemMessage extends AgentMessageBase, SystemModelMessage {}

export interface AgentAssistantMessage extends AgentMessageBase, AssistantModelMessage {
  usage?: Partial<LanguageModelUsage>;
  finishReason?: string;
}

export interface AgentToolMessage extends AgentMessageBase, ToolModelMessage {}

export function createUserMessage(content: UserContent, options: CreateMessageOptions = {}): AgentUserMessage {
  return { ...createMessageBase(options), role: "user", content };
}

export function createAssistantMessage(
  content: AssistantContent,
  options: Omit<Partial<AgentAssistantMessage>, "role" | "content"> = {},
): AgentAssistantMessage {
  const { id, timestamp, ...rest } = options;
  return { ...createMessageBase({ id, timestamp }), role: "assistant", content, ...rest };
}

export function createToolMessage(content: ToolContent, options: CreateMessageOptions = {}): AgentToolMessage {
  return { ...createMessageBase(options), role: "tool", content };
}

export function createCustomMessage<T extends AgentCustomMessageType>(
  type: T,
  data: AgentCustomMessageData<T>,
  options: CreateMessageOptions = {},
): AgentCustomMessages[T] {
  return { ...createMessageBase(options), role: "custom", type, data } as unknown as AgentCustomMessages[T];
}

export async function buildModelMessages(options: {
  history: AgentMessage[];
  current: AgentMessage[];
  activeInputs?: readonly AgentMessage[];
  live?: AgentMessage[];
  pluginHost: PluginHost;
  context: Omit<ModelMessageContext, "history" | "current" | "activeInputs" | "live">;
}): Promise<ModelMessage[]> {
  const history = await options.pluginHost.helpers.transformMessages(options.history, options.context);
  const context: ModelMessageContext = Object.freeze({
    ...options.context,
    history: Object.freeze([...history]),
    current: Object.freeze([...options.current]),
    activeInputs: Object.freeze([...(options.activeInputs ?? options.current)]),
    ...(options.live ? { live: Object.freeze([...options.live]) } : {}),
  });
  const allMessages = [...context.history, ...context.current];
  const result: ModelMessage[] = [];

  for (const message of allMessages) {
    if (message.role === "custom") {
      const converted = await options.pluginHost.helpers.toModelMessages(message, context);
      if (converted.length > 0) {
        for (const output of converted) {
          if (!context.projection?.origin(output)) context.projection?.inherit(output, [message]);
        }
        result.push(...(converted as ModelMessage[]));
      }
      continue;
    }

    if (isModelMessageRole(message.role)) {
      const output = toPlainModelMessage(message);
      context.projection?.inherit(output, [message]);
      result.push(output);
    }
  }

  return answerInterruptedCalls(result);
}

/**
 * Tool calls the history holds no result for (the process stopped while they ran) answered as unknown, as the tool
 * journal answers a call it cannot vouch for: the model checks before acting again, and the provider takes the request
 * (it refuses a call without a result, so a session cut off mid-call could never carry on).
 */
function answerInterruptedCalls(messages: readonly ModelMessage[]): ModelMessage[] {
  const answered = new Set<string>();
  for (const message of messages)
    if ((message.role === "tool" || message.role === "assistant") && typeof message.content !== "string")
      for (const part of message.content) if (part.type === "tool-result") answered.add(part.toolCallId);
  const notice = new ToolJournalNotice("execution_unknown");
  const output: ModelMessage[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    output.push(message);
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    const results: ToolContent = message.content
      .filter((part) => part.type === "tool-call" && part.providerExecuted !== true && !answered.has(part.toolCallId))
      .map((part) => {
        const call = part as Extract<typeof part, { type: "tool-call" }>;
        return {
          type: "tool-result",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: {
            type: "json",
            value: { automaticReplayBlocked: true, executionStatus: notice.executionStatus, code: notice.code, message: notice.message },
          },
        };
      });
    if (!results.length) continue;
    // Right after the calls: in the tool message that answers the others, or in one of their own.
    const next = messages[index + 1];
    if (next?.role === "tool") {
      output.push({ ...next, content: [...next.content, ...results] });
      index++;
    } else output.push({ role: "tool", content: results });
  }
  return output;
}

function createMessageBase(options: CreateMessageOptions = {}): AgentMessageBase {
  return { id: options.id ?? createRandomId(), timestamp: options.timestamp ?? clock.now() };
}

function isModelMessageRole(role: AgentMessage["role"]): role is Exclude<AgentMessage["role"], "custom"> {
  return role === "system" || role === "user" || role === "assistant" || role === "tool";
}

function toPlainModelMessage(message: AgentUserMessage | AgentAssistantMessage | AgentToolMessage | Extract<AgentMessage, { role: "system" }>): ModelMessage {
  switch (message.role) {
    case "system":
      return { role: "system", content: message.content };
    case "user":
      return { role: "user", content: message.content };
    case "assistant": {
      const next: ModelMessage = { role: "assistant", content: message.content };
      if ("providerOptions" in message && message.providerOptions !== undefined) {
        (next as { providerOptions?: unknown }).providerOptions = message.providerOptions;
      }
      return next;
    }
    case "tool": {
      const next: ModelMessage = { role: "tool", content: message.content };
      if ("providerOptions" in message && message.providerOptions !== undefined) {
        (next as { providerOptions?: unknown }).providerOptions = message.providerOptions;
      }
      return next;
    }
  }
}
