import { errorFields, type Clock } from "@yesimbot/foundation";
import type { AgentWechatClient, AgentWechatMediaAsset, AgentWechatMessage } from "@yesimbot/wechat-transport";
import type { Part } from "koishi-plugin-yesimbot/kernel";

import { log } from "./log.js";
import { sleep } from "./sleep.js";

/** Formats Core and vision models read directly; anything else (WXGF, HEVC) is tried through the daemon's preview copy. */
const READABLE_IMAGE = /^image\/(jpeg|png|gif|webp)$/;

/** Best copy first. A thumbnail is still better than no picture. */
const VARIANTS = ["original", "best", "standard", "normal", "encoded", "thumbnail"];

/**
 * How long a message waits while the daemon's download is on its way. A 2 MB sticker took 27 s from Tencent's CDN
 * (2026-11-23), with no progress reported until it was done, so the wait follows the job's state, not its bytes.
 */
const MEDIA_WAIT_MS = 60_000;

/** Download job states that may still bring the bytes. */
const LIVE_JOB = new Set(["queued", "running", "available"]);

/** Core keeps at most 5 MiB of an incoming picture or file (text files 1 MiB); a larger one is not fetched at all. */
const FILE_MAX_BYTES = 5 * 1024 * 1024;

const QUOTED_KINDS: Readonly<Record<number, string>> = { 34: "[语音]", 43: "[视频]", 48: "[位置]" };

/** At most this many pictures, videos and files of one forwarded chat history are read; the model looks at each. */
/** Media of a forwarded history read at most; Core keeps 20 pictures of one message by default. */
const FORWARDED_MAX_ITEMS = 20;
/** A forwarded item's line: `#N time sender: text`, N being the number its media carries as `recordItem`. */
const FORWARDED_ITEM_LINE = /^\s*#(\d+)[ :]/;

export type MediaReader = Pick<AgentWechatClient, "mediaAssets" | "mediaContent" | "transferMedia" | "job">;

/** A file's bytes, or why they were not read (Core's file failure codes). */
export type InboundFile =
  | { readonly bytes: Uint8Array; readonly mediaType: string; readonly filename?: string }
  | { readonly failure: "too_large" | "timeout" | "download_failed"; readonly filename?: string };

type AssetRead<T> = (asset: AgentWechatMediaAsset) => Promise<T | undefined>;

/** Which of a message's assets a read is about. */
type AssetSelect = (asset: AgentWechatMediaAsset) => boolean;

/** The clock the daemon's download wait is measured on, and the caller's cancellation. */
export interface MediaOptions {
  readonly clock: Clock;
  readonly signal?: AbortSignal;
}

export interface InboundImage {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}

/** A picture, video or file inside a forwarded chat history, by its position there (from 1). */
export type ForwardedItem =
  | { readonly item: number; readonly kind: "image"; readonly image?: InboundImage }
  | { readonly item: number; readonly kind: "file"; readonly file: InboundFile }
  | { readonly item: number; readonly kind: "video" };

/** The media of a forwarded chat history that were read, and how many more it holds. */
export interface ForwardedMedia {
  readonly items: readonly ForwardedItem[];
  readonly omitted: number;
}

export interface InboundReaders {
  readonly image: (message: AgentWechatMessage) => Promise<InboundImage | undefined>;
  readonly file: (message: AgentWechatMessage) => Promise<InboundFile>;
  readonly forwarded: (message: AgentWechatMessage) => Promise<ForwardedMedia>;
}

/** The quoted message of a quote reply, as Core keeps it in the record's quote. */
export interface InboundQuote {
  readonly id: string;
  readonly user?: { readonly id: string; readonly name?: string };
  readonly parts: Part[];
}

/**
 * Parts for one incoming message, or undefined when it is not something people say (system notices, recalled
 * messages). Pictures, stickers and files go to Core with their bytes; voice and video are named in text, so the bot
 * is told they arrived, never that it heard or watched them.
 */
export async function messageParts(message: AgentWechatMessage, selfId: string, read: InboundReaders): Promise<Part[] | undefined> {
  if (message.recall || message.type === 10000) return undefined;
  const parts: Part[] = [];
  if (message.mentions?.self === true) parts.push({ type: "mention", userId: selfId });
  if (message.mentions?.all === true) parts.push({ type: "mention", scope: "all" });
  const body = message.body?.trim() ?? "";
  switch (message.type) {
    case 1:
      if (!body) return undefined;
      parts.push(text(message.body!));
      break;
    case 3:
    case 47: {
      const image = await read.image(message);
      parts.push(
        image ? { type: "image", src: dataUrl(image.mediaType, image.bytes) } : text(message.type === 3 ? "[图片（未能读取）]" : "[表情（未能读取）]"),
      );
      break;
    }
    case 34:
      parts.push(text("[语音消息]\n[语音尚未转写]"));
      break;
    case 43:
      parts.push(text("[视频]\n[视频内容尚未读取]"));
      break;
    case 48:
      parts.push(text(body ? `[位置] ${body}` : "[位置]"));
      break;
    case 49:
      if (message.appMessageType === 6) {
        parts.push(filePart(await read.file(message), body));
        break;
      }
      if (message.appMessageType === 19) {
        parts.push(...forwardedHistory(body || "[聊天记录]", await read.forwarded(message)));
        break;
      }
      // A quote reply's own words; the quoted message travels as the message's quote.
      parts.push(text(appMessageText(message) || "[微信消息]"));
      break;
    default:
      parts.push(text(body || `[微信消息（类型 ${message.type}）]\n[已收到此消息，暂无法读取具体内容]`));
  }
  return parts;
}

/** The quoted message of a quote reply (type 49/57), or undefined. Only WeChat's own summary of it is known. */
export function messageQuote(message: AgentWechatMessage): InboundQuote | undefined {
  const quote = message.quote;
  if (message.type !== 49 || message.appMessageType !== 57 || !quote?.serverId) return undefined;
  const link = quote.embeddedLink?.url?.trim() ? [quote.embeddedLink.title?.trim(), quote.embeddedLink.url.trim()].filter(Boolean).join("\n") : "";
  const summary =
    quote.state === "recalled"
      ? "[已撤回的消息]"
      : quote.embeddedText?.trim() ||
        link ||
        (quote.embeddedImage || quote.type === 3 ? "[图片]" : quote.embeddedSticker || quote.type === 47 ? "[表情]" : (QUOTED_KINDS[quote.type] ?? ""));
  return {
    id: quote.serverId,
    ...(quote.senderId ? { user: { id: quote.senderId, ...(quote.senderName ? { name: quote.senderName } : {}) } } : {}),
    parts: summary ? [text(summary)] : [],
  };
}

/** The pictures, videos and files of a forwarded chat history, read in parallel, the first few by their position. */
export async function readForwardedMedia(api: MediaReader, account: string, message: AgentWechatMessage, options: MediaOptions): Promise<ForwardedMedia> {
  const assets = (await api.mediaAssets(account, message.id, options.signal)).filter((asset) => typeof asset.recordItem === "number");
  const numbers = [...new Set(assets.map((asset) => asset.recordItem!))].sort((a, b) => a - b);
  const items = await Promise.all(
    numbers.slice(0, FORWARDED_MAX_ITEMS).map(async (item): Promise<ForwardedItem> => {
      const select: AssetSelect = (asset) => asset.recordItem === item;
      const kind = assets.find(select)!.kind;
      if (kind === "image") return { item, kind, image: await readMessageImage(api, account, message, options, select) };
      if (kind === "file") return { item, kind, file: await readMessageFile(api, account, message, options, select) };
      return { item, kind: "video" };
    }),
  );
  return { items, omitted: Math.max(0, numbers.length - FORWARDED_MAX_ITEMS) };
}

/** The message's picture or sticker bytes, in a format a model can look at. */
export async function readMessageImage(
  api: MediaReader,
  account: string,
  message: AgentWechatMessage,
  options: MediaOptions,
  select: AssetSelect = (asset) => asset.kind === "image" || asset.kind === "sticker",
): Promise<InboundImage | undefined> {
  const { signal } = options;
  const result = await readMessageAsset(api, account, message, select, undefined, options, async (asset) => {
    for (const representation of ["original", "preview"] as const) {
      try {
        const content = await api.mediaContent(account, asset.id, { representation, signal });
        const mediaType = baseType(content.contentType);
        if (READABLE_IMAGE.test(mediaType) && content.bytes.byteLength > 0) return { bytes: content.bytes, mediaType };
      } catch (error) {
        // Not cached in this representation; try the next.
        log.debug("media.representation_unavailable", { representation, ...errorFields(error) });
      }
    }
    return undefined;
  });
  return result && "bytes" in result ? result : undefined;
}

/** The message's file bytes, up to Core's limit. */
export async function readMessageFile(
  api: MediaReader,
  account: string,
  message: AgentWechatMessage,
  options: MediaOptions,
  select: AssetSelect = (asset) => asset.kind === "file",
): Promise<InboundFile> {
  const { signal } = options;
  let filename: string | undefined;
  const result = await readMessageAsset(api, account, message, select, FILE_MAX_BYTES, options, async (asset) => {
    filename = asset.filename?.trim() || filename;
    try {
      const content = await api.mediaContent(account, asset.id, { maxBytes: FILE_MAX_BYTES, signal });
      if (content.bytes.byteLength > FILE_MAX_BYTES) return { failure: "too_large" as const };
      return { bytes: content.bytes, mediaType: baseType(content.contentType) || "application/octet-stream" };
    } catch (error) {
      log.debug("media.file_download_failed", { ...errorFields(error) });
      return { failure: "download_failed" as const };
    }
  });
  filename ??= result && "filename" in result ? result.filename : undefined;
  const named = filename ? { filename } : {};
  if (!result) return { failure: "timeout", ...named };
  return { ...result, ...named };
}

/**
 * The history's lines with each picture, file or video right after its own item (`#N`). One whose line is not in the
 * body (cut off at the daemon's length limit) follows the lines under its number.
 */
function forwardedHistory(body: string, forwarded: ForwardedMedia): Part[] {
  const left = new Map(forwarded.items.map((entry) => [entry.item, entry]));
  const parts: Part[] = [];
  let lines: string[] = [];
  let current: ForwardedItem | undefined;
  const close = () => {
    if (!current) return;
    parts.push(text(lines.join("\n")), ...placedParts(current));
    left.delete(current.item);
    lines = [];
    current = undefined;
  };
  for (const line of body.split("\n")) {
    const item = FORWARDED_ITEM_LINE.exec(line);
    if (item) {
      close();
      current = left.get(Number(item[1]));
    }
    lines.push(line);
  }
  close();
  if (lines.length) parts.push(text(lines.join("\n")));
  for (const entry of left.values()) parts.push(...forwardedParts(entry));
  if (forwarded.omitted > 0) parts.push(text(`[聊天记录里另有 ${forwarded.omitted} 个图片、视频或文件未读取]`));
  return parts;
}

/** An item's media under its own line, which already says who sent it and when. */
function placedParts(entry: ForwardedItem): Part[] {
  switch (entry.kind) {
    case "image":
      return [entry.image ? { type: "image", src: dataUrl(entry.image.mediaType, entry.image.bytes) } : text("[图片（未能读取）]")];
    case "file":
      return [filePart(entry.file, "")];
    case "video":
      return [text("[视频（内容尚未读取）]")];
  }
}

function forwardedParts(entry: ForwardedItem): Part[] {
  const label = `[聊天记录第 ${entry.item} 条`;
  switch (entry.kind) {
    case "image":
      return entry.image
        ? [text(`${label}：图片]`), { type: "image", src: dataUrl(entry.image.mediaType, entry.image.bytes) }]
        : [text(`${label}：图片（未能读取）]`)];
    case "file":
      return [text(`${label}：文件]`), filePart(entry.file, "")];
    case "video":
      return [text(`${label}：视频（内容尚未读取）]`)];
  }
}

function filePart(file: InboundFile, body: string): Part {
  const title = file.filename?.trim() || body || undefined;
  if ("failure" in file) return { type: "file", ...(title ? { title } : {}), failure: file.failure };
  return { type: "file", src: dataUrl(file.mediaType, file.bytes), ...(title ? { title } : {}) };
}

function dataUrl(mediaType: string, bytes: Uint8Array): string {
  return `data:${mediaType};base64,${Buffer.from(bytes).toString("base64")}`;
}

function text(content: string): Part {
  return { type: "text", text: content };
}

function appMessageText(message: AgentWechatMessage): string {
  const body = message.body?.trim() ?? "";
  const url = message.link?.url?.trim();
  if (url && /^https?:\/\//.test(url) && !body.includes(url)) {
    const title = message.link?.title?.trim();
    return [body || title || "[链接]", url].join("\n");
  }
  return body;
}

/**
 * Reads the best cached copy of a message's media. The daemon downloads media by itself; when no copy is cached yet
 * this waits for it, and asks for a transfer once if nothing is on its way. Undefined when nothing could be read in time
 * or every download failed.
 */
async function readMessageAsset<T extends object>(
  api: MediaReader,
  account: string,
  message: AgentWechatMessage,
  select: AssetSelect,
  maxBytes: number | undefined,
  { clock, signal }: MediaOptions,
  read: AssetRead<T>,
): Promise<T | { failure: "too_large"; filename?: string } | undefined> {
  const deadline = clock.now() + MEDIA_WAIT_MS;
  let requested = false;
  for (let delay = 250; ; delay = Math.min(delay * 2, 1000)) {
    const assets = (await api.mediaAssets(account, message.id, signal)).filter(select);
    if (maxBytes !== undefined) {
      const oversized = assets.find((asset) => (asset.byteLength ?? asset.advertisedByteLength ?? 0) > maxBytes);
      if (oversized) return { failure: "too_large", ...(oversized.filename ? { filename: oversized.filename } : {}) };
    }
    for (const asset of rank(assets.filter((item) => item.state === "available"))) {
      const value = await read(asset);
      if (value) return value;
    }
    const pending = assets.filter((asset) => asset.state === "pending");
    // A download that failed is asked for again once, like one that never started.
    const retry = assets.some((asset) => (asset.state === "failed" || asset.state === "cancelled") && asset.retryable);
    if (!pending.length && (requested || !retry)) return undefined;
    if (pending.some((asset) => asset.jobId)) {
      if (await downloadsFailed(api, account, pending, signal)) return undefined;
    } else if (!requested) {
      requested = true;
      // An item of a forwarded history is one of several assets of its message: ask for that one.
      const item = assets.some((asset) => typeof asset.recordItem === "number") ? rank(assets.filter((asset) => asset.state !== "available"))[0] : undefined;
      await api
        .transferMedia(account, message.id, "best", signal, item?.id)
        .catch((error: unknown) => log.debug("media.transfer_request_failed", { ...errorFields(error) }));
    }
    if (clock.now() + delay > deadline) return undefined;
    await sleep(delay, signal);
  }
}

/** True when every known download job for these assets has ended without the bytes. A job that cannot be looked up may still be running. */
async function downloadsFailed(api: MediaReader, account: string, pending: AgentWechatMediaAsset[], signal: AbortSignal | undefined): Promise<boolean> {
  const jobs = pending.flatMap((asset) => (asset.jobId ? [asset.jobId] : []));
  const states = await Promise.all(
    jobs.map((id) =>
      api.job(account, id, signal).then(
        (job) => job.state,
        (error: unknown) => {
          log.debug("media.job_unavailable", { job: id, ...errorFields(error) });
          return undefined;
        },
      ),
    ),
  );
  return states.every((state) => state !== undefined && !LIVE_JOB.has(state));
}

function baseType(contentType: string): string {
  return contentType.split(";", 1)[0]!.trim().toLowerCase();
}

function rank(assets: AgentWechatMediaAsset[]): AgentWechatMediaAsset[] {
  const order = (asset: AgentWechatMediaAsset) => {
    const index = VARIANTS.indexOf(asset.variant);
    return index < 0 ? VARIANTS.length : index;
  };
  return [...assets].sort((left, right) => order(left) - order(right));
}
