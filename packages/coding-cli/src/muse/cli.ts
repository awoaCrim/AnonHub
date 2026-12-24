import { run } from "../process.js";
import type { Json } from "../protocol.js";
import { clip, object, objects, oneLine, string } from "../values.js";

/** `muse-cli` exits with this for a login that is missing or expired, and for arguments it does not know. */
const AUTH_EXIT = 2;

/** The login on this computer is missing or no longer accepted. */
export class LoginNeeded extends Error {
  constructor() {
    super("Muse 在这台电脑上没有登录，或登录已过期。请主人先在浏览器登录 muse.ai，再在这台电脑的终端里运行 muse-cli auth export，然后再发。");
  }
}

/** Runs one `muse-cli` command, all of which print one JSON value. */
async function muse(args: readonly string[]): Promise<unknown> {
  const { code, stdout, stderr } = await run("muse-cli", args);
  if (code === AUTH_EXIT && /auth error/i.test(stderr)) throw new LoginNeeded();
  if (code !== 0) throw new Error(clip(oneLine(stderr || stdout) || `muse-cli 以退出码 ${code} 结束。`, 600));
  return JSON.parse(stdout) as unknown;
}

/** One thing in a chat's history. */
export interface MuseEvent {
  seq: number;
  name: string;
  payload: Json;
  replyTo?: string;
  messageId?: string;
}

export interface Chat {
  id: string;
  title: string;
  updatedAt: number;
}

export async function chats(): Promise<Chat[]> {
  return objects(object(await muse(["raw", "sessions.list"])).sessions).flatMap((row) => {
    const id = string(row.session_id);
    return id && row.is_thread === true && row.archived !== true ? [{ id, title: string(row.title) ?? "", updatedAt: Number(row.updated_at_ms ?? 0) }] : [];
  });
}

export async function startChat(title: string | undefined): Promise<string> {
  const started = object(await muse(["session-start", ...(title ? ["--title", title] : [])]));
  const id = string(started.session_id) ?? string(started.id);
  if (!id) throw new Error("Muse 没有给出新会话的编号。");
  return id;
}

/** The newest events of a chat, the oldest first. */
export async function history(chat: string, limit: number): Promise<MuseEvent[]> {
  const answer = object(await muse(["history", "--thread", chat, "--limit", String(limit), "--raw"]));
  return objects(answer.chat_events)
    .map((row) => {
      const payload = object(row.payload);
      return {
        seq: Number(row.seq ?? 0),
        name: string(row.event_name) ?? "",
        payload,
        replyTo: string(row.reply_to_message_id) ?? string(payload.reply_to_message_id),
        messageId: string(payload.message_id) ?? string(row.message_id),
      };
    })
    .toSorted((a, b) => a.seq - b.seq);
}

export async function sendMessage(chat: string, message: string): Promise<void> {
  await muse(["send", "--thread", chat, "--", message]);
}

/** Whether there was a turn to cancel. */
export async function cancelTurn(chat: string): Promise<boolean> {
  return object(await muse(["raw", "chat.cancel", "--body", JSON.stringify({ session_id: chat })])).cancelled === true;
}

export interface Approval {
  id: string;
  title: string;
}

/** What Muse waits for its owner to allow, in any of its chats. */
export async function approvals(at: number): Promise<Approval[]> {
  const answer = object(await muse(["raw", "egress.approvals"]));
  return objects(answer.pending_approvals ?? answer.pending).flatMap((row) => {
    const id = string(row.approval_id);
    const expires = Number(row.request_expires_at_ms ?? row.expires_at_ms ?? 0);
    if (!id || (row.status !== undefined && row.status !== "pending") || (expires > 0 && expires <= at)) return [];
    const display = object(row.display);
    const title = string(display.short_explanation) ?? string(display.action_description) ?? string(display.summary_title) ?? string(row.host) ?? "";
    return [{ id, title: clip(oneLine(title), 300) }];
  });
}

/** Saves the files a message holds into `directory`; one already there under the same name is left as it is. */
export async function saveFiles(chat: string, messageId: string, limit: number, directory: string): Promise<{ file?: string; error?: string }[]> {
  const { code, stdout, stderr } = await run("muse-cli", ["download", messageId, "--thread", chat, "--limit", String(limit), "-o", directory]);
  let rows: unknown;
  try {
    rows = JSON.parse(stdout);
  } catch {
    // It names no file when it could not even begin.
    return [{ error: clip(oneLine(stderr || stdout) || `muse-cli 以退出码 ${code} 结束。`, 300) }];
  }
  return objects(rows).map((row) => {
    const error = string(row.error);
    return error ? { error: clip(oneLine(error), 300) } : { file: string(row.file) };
  });
}
