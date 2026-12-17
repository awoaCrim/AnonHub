import type { AssistantMessage, Message, TextContent, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { createJsonlStorage, type AgentMessage } from "@yesimbot/agent-runtime";

import { SUMMARY_HEADER } from "./compaction.js";
import { taskContextText } from "./context.js";

/** What a call cut off before its result is answered with: it may have run, and is not run again. */
const UNKNOWN_RESULT = JSON.stringify({
  code: "execution_unknown",
  executionStatus: "unknown",
  message: "这次操作中途被打断，结果未知：可能已经改变了外部状态，没有自动重做。先核实实际状态，再决定重做还是继续。",
});

/**
 * A task session kept by the earlier engine (`tasks/<id>.jsonl`) as pi messages, for the conversation that carries it on:
 * its latest compaction's summary and what it kept, chat records and events as their text, and every call with its
 * result, a call cut off before its result answered as unknown. Nothing when the task has no such session.
 */
export async function legacySession(
  path: string,
  compaction: { readonly summary: string; readonly keepFrom: string } | undefined,
  model: Pick<AssistantMessage, "api" | "provider" | "model">,
  timestamp: number,
): Promise<Message[] | undefined> {
  let stored = (await createJsonlStorage(path).read()).flatMap((entry) =>
    entry.type === "message" ? [{ id: entry.id, message: entry.data as AgentMessage }] : [],
  );
  if (!stored.length) return undefined;
  const messages: Message[] = [];
  if (compaction) {
    const at = stored.findIndex((item) => item.id === compaction.keepFrom);
    stored = at < 0 ? [] : stored.slice(at);
    messages.push({ role: "user", content: `${SUMMARY_HEADER}\n\n${compaction.summary}`, timestamp });
  }
  const pending = new Map<string, string>();
  const settle = () => {
    for (const [toolCallId, toolName] of pending)
      messages.push({ role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: UNKNOWN_RESULT }], isError: true, timestamp });
    pending.clear();
  };
  for (const { message } of stored) {
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type !== "tool-result") continue;
        pending.delete(part.toolCallId);
        const output = part.output as { type?: string; value?: unknown };
        const text = typeof output.value === "string" ? output.value : JSON.stringify(output.value ?? null);
        messages.push({
          role: "toolResult",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          content: [{ type: "text", text }],
          isError: output.type?.startsWith("error") ?? false,
          timestamp,
        } satisfies ToolResultMessage);
      }
      continue;
    }
    settle();
    if (message.role === "assistant") {
      const content: (TextContent | ToolCall)[] = [];
      for (const part of typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content) {
        if (part.type === "text" && part.text.trim()) content.push({ type: "text", text: part.text });
        if (part.type === "tool-call") {
          content.push({ type: "toolCall", id: part.toolCallId, name: part.toolName, arguments: (part.input ?? {}) as ToolCall["arguments"] });
          pending.set(part.toolCallId, part.toolName);
        }
      }
      if (!content.length) continue;
      messages.push({
        role: "assistant",
        content,
        ...model,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: pending.size ? "toolUse" : "stop",
        timestamp,
      } as AssistantMessage);
      continue;
    }
    const text = taskContextText([message]).join("\n\n").trim();
    if (text) messages.push({ role: "user", content: text, timestamp });
  }
  settle();
  return messages;
}
