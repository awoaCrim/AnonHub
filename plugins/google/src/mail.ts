import { stripInvisible, withoutTracking } from "@yesimbot/foundation";
import { z } from "zod/v4";

export const address = z
  .string()
  .email()
  .max(320)
  .refine((value) => !/[\r\n\0]/.test(value));

export const header = z
  .string()
  .max(500)
  .refine((value) => !/[\r\n\0]/.test(value));

export const mailSchema = z
  .object({
    to: z.array(address).min(1).max(50),
    cc: z.array(address).max(50).optional(),
    bcc: z.array(address).max(50).optional(),
    subject: header,
    body: z.string().max(64_000),
    threadId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,200}$/)
      .optional(),
    inReplyTo: header.optional(),
  })
  .strict();

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export interface GmailPart {
  mimeType?: string;
  filename?: string;
  headers?: Array<{ name?: string; value?: string }>;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: GmailPart[];
}

export interface GmailMessage {
  id?: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  payload?: GmailPart;
}

/** Plain-text UTF-8 MIME. Addresses and headers cannot inject additional message headers. */
export function rawMail(input: z.infer<typeof mailSchema>, messageId: string): string {
  const mail = mailSchema.parse(input);
  const words: string[] = [];
  let part = "";
  for (const char of mail.subject) {
    if (Buffer.byteLength(part + char) > 42) {
      words.push(part);
      part = "";
    }
    part += char;
  }
  words.push(part);
  const subject = words.map((word) => `=?UTF-8?B?${Buffer.from(word).toString("base64")}?=`).join("\r\n ");
  const body =
    Buffer.from(mail.body.replace(/\r?\n/g, "\r\n"))
      .toString("base64")
      .match(/.{1,76}/g)
      ?.join("\r\n") ?? "";
  const headers = [
    `To: ${mail.to.join(", ")}`,
    ...(mail.cc?.length ? [`Cc: ${mail.cc.join(", ")}`] : []),
    ...(mail.bcc?.length ? [`Bcc: ${mail.bcc.join(", ")}`] : []),
    `Subject: ${subject}`,
    `Message-ID: <${messageId}@yesimbot.local>`,
    ...(mail.inReplyTo ? [`In-Reply-To: ${mail.inReplyTo}`, `References: ${mail.inReplyTo}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  return Buffer.from(`${headers.join("\r\n")}\r\n\r\n${body}\r\n`).toString("base64url");
}

/** Mail text as a person reads it: invisible padding gone, share and click tracking removed from links, blank runs and long quoted blocks folded. */
export function cleanMailText(text: string): string {
  const lines = stripInvisible(text.replace(/\r\n?/g, "\n"))
    .replace(/https?:\/\/[^\s<>()"']+/g, (url) => withoutTracking(url))
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim());
  const kept: string[] = [];
  for (let index = 0; index < lines.length;) {
    if (lines[index]!.startsWith(">")) {
      let end = index;
      while (end < lines.length && lines[end]!.startsWith(">")) end++;
      if (end - index >= 3) kept.push(`（引用 ${end - index} 行已省略）`);
      else kept.push(...lines.slice(index, end));
      index = end;
    } else {
      kept.push(lines[index]!);
      index++;
    }
  }
  return kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * One mail as the model reads it. `own` is the mailbox's own address: a `to` that is only that address is left out.
 * The RFC `messageId` (what a reply sends as `inReplyTo`) and the `threadId` (only when it differs from `id`) are given
 * with a read, not in a listing.
 */
export function mailView(message: GmailMessage, includeBody = false, bodyLimit = 48_000, own?: string) {
  const headers = Array.isArray(message.payload?.headers) ? message.payload.headers : [];
  const get = (name: string) => {
    const value = headers.find((item) => typeof item.name === "string" && item.name.toLowerCase() === name)?.value?.slice(0, 1000);
    return value === undefined ? undefined : plainLine(value);
  };
  const to = get("to");
  const mine = own?.toLowerCase();
  const view = {
    id: message.id,
    threadId: message.threadId !== message.id ? message.threadId : undefined,
    subject: get("subject"),
    from: get("from"),
    to: to && mine && addressesOf(to).every((one) => one === mine) ? undefined : to,
    cc: get("cc"),
    date: get("date"),
    messageId: includeBody ? get("message-id") : undefined,
    labels: message.labelIds,
    snippet: typeof message.snippet === "string" ? plainLine(message.snippet.slice(0, 500)) : undefined,
  };
  if (!includeBody) return view;
  const plain: string[] = [],
    html: string[] = [],
    attachments: Array<{ id?: string; name: string; mimeType?: string; size?: number }> = [];
  let budget = 64_000,
    visited = 0;
  const walk = (part: GmailPart | undefined, depth: number) => {
    if (!part || depth > 12 || ++visited > 100) return;
    if (part.filename)
      attachments.push({ id: part.body?.attachmentId, name: String(part.filename).slice(0, 200), mimeType: part.mimeType, size: part.body?.size });
    else if (budget && typeof part.body?.data === "string" && ["text/plain", "text/html"].includes(part.mimeType ?? "")) {
      const text = Buffer.from(part.body.data.slice(0, Math.ceil((budget * 4) / 3) + 4), "base64url")
        .toString("utf8")
        .slice(0, budget);
      (part.mimeType === "text/plain" ? plain : html).push(text);
      budget -= text.length;
    }
    if (Array.isArray(part.parts)) for (const child of part.parts) walk(child, depth + 1);
  };
  walk(message.payload, 0);
  const text = cleanMailText(plain.length ? plain.join("\n") : htmlText(html.join("\n")));
  return { ...view, body: text.slice(0, bodyLimit), truncated: budget === 0 || text.length > bodyLimit || visited > 100, attachments };
}

/** The attachment of a message named by its file name or its attachment ID, with the ID this copy of the message gives it. */
export function findAttachment(message: GmailMessage, wanted: string): { attachmentId: string; name: string; mimeType?: string; size?: number } | undefined {
  let visited = 0;
  const walk = (part: GmailPart | undefined, depth: number): ReturnType<typeof findAttachment> => {
    if (!part || depth > 12 || ++visited > 100) return undefined;
    const attachmentId = part.body?.attachmentId;
    if (part.filename && attachmentId && (part.filename === wanted || attachmentId === wanted))
      return { attachmentId, name: String(part.filename).slice(0, 200), mimeType: part.mimeType, size: part.body?.size };
    for (const child of Array.isArray(part.parts) ? part.parts : []) {
      const found = walk(child, depth + 1);
      if (found) return found;
    }
    return undefined;
  };
  return walk(message.payload, 0);
}

function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(nbsp|amp|lt|gt|quot|apos));/gi, (whole, dec, hex, name) => {
    if (name) return ENTITIES[name.toLowerCase()]!;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** The text of an HTML mail: scripts and styles dropped, block ends kept as line breaks, a link kept as its text and address. */
function htmlText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<a\b[^<>]*?\bhref\s*=\s*["']([^"']*)["'][^<>]*>([\s\S]*?)<\/a\s*>/gi, (_whole, href: string, label: string) => {
        const shown = label.replace(/<[^<>]*>/g, " ").trim();
        const url = /^https?:/i.test(href) ? decodeEntities(href) : "";
        return !url || shown === url ? ` ${shown || url} ` : ` ${shown || "链接"} (${url}) `;
      })
      .replace(/<br\s*\/?>|<\/(?:p|div|tr|li|h[1-6]|table|blockquote)\s*>/gi, "\n")
      .replace(/<[^<>]*>/g, " "),
  );
}

/** Gmail snippets arrive HTML-escaped. */
function plainLine(text: string) {
  return stripInvisible(decodeEntities(text)).replace(/\s+/g, " ").trim();
}

function addressesOf(header: string) {
  return (header.match(/[^\s<>,;"']+@[^\s<>,;"']+/g) ?? []).map((one) => one.toLowerCase());
}
