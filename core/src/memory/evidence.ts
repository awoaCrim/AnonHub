import type { ChannelContext } from "../channels/index.js";
import { formatPart, type MessageRecord } from "../messages/index.js";
import { refuse } from "./errors.js";
import type { ReadMessages } from "./types.js";

export function messageInConversation(message: MessageRecord, context: ChannelContext): boolean {
  if (!message.messageId || !message.user?.id || !Array.isArray(message.parts) || !Number.isFinite(message.timestamp)) return false;
  if (message.platform !== context.platform || message.selfId !== context.selfId || message.channel?.id !== context.channelId) return false;
  if ((message.channel.type === 1) !== (context.type === "direct")) return false;
  // A direct conversation's input may include the bot's actual delivered messages, and the account holder's whispers:
  // a whisper belongs to the conversation it was said in, where only the bot hears it.
  return context.type !== "direct" || message.whisper === true || message.user?.id === context.userId || message.user?.id === context.selfId;
}

export function containsCredential(text: string): boolean {
  return /-----BEGIN .*PRIVATE KEY-----|\bsk-[a-z\d_-]{12,}|\bBearer\s+[a-z\d._-]{12,}|(?:password|passwd|api[_ -]?key|access[_ -]?token|密码|密钥)\s*(?:[:=：]|是)\s*["']?\S{4,}/i.test(
    text,
  );
}

/** Evidence comes from the conversation's persisted log, never the live request or a summary. */
export async function checkSources(read: ReadMessages, context: ChannelContext, ids: readonly string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (!unique.length) throw refuse("memory_sources_required");
  let messages: MessageRecord[];
  try {
    messages = await read(unique);
  } catch (cause) {
    throw refuse("memory_source_missing", String(cause));
  }
  for (const id of unique) {
    const matches = messages.filter((message) => message.messageId === id);
    if (matches.length !== 1 || !messageInConversation(matches[0]!, context)) throw refuse("memory_source_missing");
    if (containsCredential(messageText(matches[0]!))) throw refuse("memory_source_credential");
  }
  return unique;
}

/** Readable text of a stored message, by Core's own renderer so placeholders match model history. */
export function messageText(message: Pick<MessageRecord, "parts">): string {
  return message.parts
    .map((part) => {
      try {
        return formatPart(part);
      } catch {
        return "[内容无法显示]";
      }
    })
    .join("");
}
