import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";

import { MAX_FILE_TRANSFER_BYTES } from "@yesimbot/contracts";
import { decodeBase64, detectImageType, type Clock } from "@yesimbot/foundation";
import type { ChannelContext } from "koishi-plugin-yesimbot/kernel";

import type { AdminAuth } from "../admin-auth.js";
import type { Host } from "../host.js";
import { authorizeOwner, type HttpContext } from "./plugins.js";

export const ATTACHMENT_PATH = "/yesimbot/api/v1/chat/attachment";

/** The largest image a message carries as an image the bot is shown. */
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;

/** One whole read: an asset, or a file from a computer that cannot read in parts. */
const FILE_MAX_BYTES = 8 * 1024 * 1024;

/** A computer's file arrives in parts this large: each part reaches the console within its 30 seconds on a slow uplink. */
const DOWNLOAD_PART_BYTES = 4 * 1024 * 1024;

const ASSET_ID = /^[a-f0-9]{32}$/;
const COMPUTER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Core = Host["yesimbot"];

/** A file in a computer's workspace: its path there, and the computer when its reference names one. */
export interface ComputerFile {
  readonly path: string;
  readonly device?: string;
}

/** A file served as it arrives: its first bytes (what it is), its size and the whole of it as a stream. */
interface StreamedFile {
  readonly head: Uint8Array;
  readonly size: number;
  readonly body: Readable;
}

/** An image or file in the conversation's own assets. */
export const assetUrl = (conversation: string, asset: string, name: string) => `${ATTACHMENT_PATH}?${new URLSearchParams({ c: conversation, asset, name })}`;

/**
 * A file in the workspace of a computer (an upload, or one the bot sent): the one its reference names, else the
 * conversation's; readable only while that computer is online.
 */
export const computerFileUrl = (conversation: string, file: ComputerFile, name: string) =>
  `${ATTACHMENT_PATH}?${new URLSearchParams({ c: conversation, file: file.path, ...(file.device ? { d: file.device } : {}), name })}`;

/** The file a `workspace://` reference names (`workspace://<computer>/path` or `workspace:///path`), or undefined for anything else. */
export function computerPath(uri: string | undefined): ComputerFile | undefined {
  const match = uri ? /^workspace:\/\/([0-9a-f-]{36})?\/(.+)$/.exec(uri) : null;
  if (!match || !isComputerPath(match[2]!)) return undefined;
  return match[1] ? { path: match[2]!, device: match[1] } : { path: match[2]! };
}

/**
 * Shows the web chat's images and files to the account holder: from the conversation's own assets, or a file on its
 * computer, which arrives in parts as the browser takes it. Only images and plain text are shown in place; anything
 * else downloads, and nothing it serves can run in the console's origin.
 */
export function installChatAttachments(
  ctx: Host,
  auth: AdminAuth,
  source: { core(): Core | undefined; context(conversation: string): Promise<ChannelContext | undefined> },
) {
  ctx.server.get(ATTACHMENT_PATH, async (http) => {
    if (!authorizeOwner(http, auth)) return;
    const core = source.core();
    const { c: conversation, asset, file, d: device, name } = http.query;
    const context = core && typeof conversation === "string" ? await source.context(conversation) : undefined;
    if (!core || !context) return fail(http, 404, "attachment_not_found");
    const filename = typeof name === "string" ? name : undefined;
    const download = http.query.download === "1";
    try {
      // An asset's ID is its content, so it never changes; a computer's file is read fresh each time.
      if (typeof asset === "string" && ASSET_ID.test(asset))
        return sendStoredFile(http, await (await core.resource.get(context)).assets.get(asset, { maxBytes: FILE_MAX_BYTES }), filename, download, true);
      if (typeof file === "string" && isComputerPath(file) && (device === undefined || (typeof device === "string" && COMPUTER_ID.test(device))))
        return sendStoredFile(http, await openComputerFile(http, core, context, file, ctx.clock, device), filename, download, false);
      return fail(http, 400, "invalid_attachment");
    } catch (error) {
      return error instanceof Error && error.message === "computer_offline" ? fail(http, 409, "computer_offline") : fail(http, 404, "attachment_not_found");
    }
  });
}

/**
 * Serves a stored image or file to the account holder: images and plain text in place, anything else as a download,
 * and nothing it serves can run in the console's origin (also used for memory attachments).
 */
export function sendStoredFile(http: HttpContext, content: Uint8Array | StreamedFile, name: string | undefined, download: boolean, cacheable: boolean): void {
  const whole = content instanceof Uint8Array ? content : undefined;
  const type = detectImageType(whole ?? (content as StreamedFile).head) ?? (whole && isText(whole) ? "text/plain; charset=utf-8" : "application/octet-stream");
  const filename = (name?.trim() ? name : "attachment")
    .split("")
    .map((char) => (isControl(char) || char === '"' || char === "\\" || char === "/" ? "_" : char))
    .join("")
    .slice(0, 200);
  http.set("Content-Type", type);
  http.set(
    "Content-Disposition",
    `${download || type === "application/octet-stream" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(filename)}`,
  );
  http.set("X-Content-Type-Options", "nosniff");
  http.set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
  http.set("Cross-Origin-Resource-Policy", "same-origin");
  if (cacheable) http.set("Cache-Control", "private, max-age=3600");
  if (whole) {
    http.body = Buffer.from(whole);
    return;
  }
  const streamed = content as StreamedFile;
  http.body = streamed.body;
  http.length = streamed.size;
}

/** A character below U+0020, or DEL. */
export function isControl(char: string): boolean {
  const code = char.charCodeAt(0);
  return code < 0x20 || code === 0x7f;
}

/** Text a person can read: valid UTF-8 without NUL bytes. */
function isText(bytes: Uint8Array): boolean {
  if (bytes.subarray(0, 8192).includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * A file on the conversation's computer. A client that reads in parts (`file-upload-100m`) sends one at a time as the
 * browser takes them; a part that fails, or a file whose size changes meanwhile, cuts the download short instead of
 * finishing it wrong. An older client reads the file whole, at most 8 MiB.
 */
async function openComputerFile(
  http: HttpContext,
  core: Core,
  context: ChannelContext,
  path: string,
  clock: Clock,
  named?: string,
): Promise<Uint8Array | StreamedFile> {
  const deviceId = named ?? core.devices.workspaceDevice(context);
  const device = deviceId ? (await core.devices.list()).find((item) => item.deviceId === deviceId && !item.revokedAt) : undefined;
  if (!deviceId || !device?.online || !device.capabilities.includes("workspace.files")) throw Error("computer_offline");
  const read = (input: { path: string; offset?: number; length?: number }, signal?: AbortSignal) =>
    readOnComputer(core, context, deviceId, input, clock.now(), signal);
  if (!device.features?.includes("file-upload-100m")) return (await read({ path })).bytes;
  const first = await read({ path, offset: 0, length: DOWNLOAD_PART_BYTES });
  if (first.bytes.length >= first.size) return first.bytes;
  const size = first.size;
  const stopped = new AbortController();
  http.res.once("close", () => stopped.abort());
  async function* parts() {
    yield first.bytes;
    for (let offset = first.bytes.length; offset < size;) {
      const part = await read({ path, offset, length: DOWNLOAD_PART_BYTES }, stopped.signal);
      if (part.size !== size || !part.bytes.length) throw Error("computer_file_changed");
      offset += part.bytes.length;
      yield part.bytes;
    }
  }
  const body = Readable.from(parts(), { objectMode: false });
  body.once("error", () => http.res.destroy());
  return { head: first.bytes, size, body };
}

/** One `workspace.files read` on the computer: the bytes, and the size of the whole file. */
async function readOnComputer(
  core: Core,
  context: ChannelContext,
  deviceId: string,
  input: { path: string; offset?: number; length?: number },
  now: number,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; size: number }> {
  const result = await core.devices.invoke(
    deviceId,
    {
      scope: context,
      operationId: randomUUID(),
      capability: "workspace.files",
      method: "read",
      input,
      expiresAt: now + 30_000,
    },
    signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  );
  const output = result.status === "succeeded" ? (result.output as { data?: unknown; size?: unknown } | undefined) : undefined;
  const data = output?.data;
  const bytes = typeof data === "string" && data.length <= Math.ceil(FILE_MAX_BYTES / 3) * 4 ? decodeBase64(data) : undefined;
  const size = input.offset === undefined ? bytes?.length : output?.size;
  if (!bytes || typeof size !== "number" || !Number.isSafeInteger(size) || size < bytes.length || size > MAX_FILE_TRANSFER_BYTES)
    throw Error("attachment_not_found");
  return { bytes, size };
}

function fail(http: HttpContext, status: number, message: string) {
  http.status = status;
  http.body = { message };
}

/** A relative path inside the conversation's directory: named segments, no backslash or control character. */
function isComputerPath(value: string): boolean {
  return (
    value.length <= 4096 &&
    value.split("/").every((segment) => segment && segment !== "." && segment !== ".." && ![...segment].some((char) => char === "\\" || isControl(char)))
  );
}
