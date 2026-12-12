import { spawn } from "node:child_process";

/**
 * The largest image handed to a model. Routes count a picture by its base64 text, a third larger, and some refuse one
 * above about 5 MB: a 5.0 MiB page screenshot (6.9 MB in base64) failed a background task with a 400 (preview, 2026-12-12).
 */
export const MODEL_IMAGE_MAX_BYTES = Math.floor(3.5 * 1024 * 1024);

/** How long one shrinking of a picture for a model may take. */
export const IMAGE_FIT_TIMEOUT_MS = 30_000;

/** A still copy only has to let a model see the picture; nothing needs more than this on the longest side. */
const MAX_SIDE = 2048;
/** Longest sides tried, largest first, until the picture fits `MODEL_IMAGE_MAX_BYTES`. */
const FIT_SIDES = [MAX_SIDE, 1536, 1024] as const;
const DEMUXERS = { "image/png": "png_pipe", "image/jpeg": "jpeg_pipe", "image/webp": "webp_pipe", "image/gif": "gif" } as const;

/** What a model route that takes only PNG and JPEG needs converted. */
export type StillConvertible = "image/webp" | "image/gif";

export type StillImageType = keyof typeof DEMUXERS;

export interface StillImageOptions {
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export function isStillConvertible(mediaType: string | undefined): mediaType is StillConvertible {
  return mediaType === "image/webp" || mediaType === "image/gif";
}

/**
 * The first frame of a WebP or GIF as PNG, through the FFmpeg the runtime image ships, for a model route that takes
 * only PNG and JPEG (Gemini through the gateway on ssh1, 2026-11-24). Undefined when FFmpeg is missing, fails, runs out
 * of time or writes more than `maxBytes`; an animated WebP fails with FFmpeg 4.4.
 */
export function firstFrameToPng(bytes: Uint8Array, mediaType: StillConvertible, options: StillImageOptions): Promise<Uint8Array | undefined> {
  return stillImageToPng(bytes, mediaType, { ...options, maxSide: MAX_SIDE });
}

/** A PNG, JPEG, WebP or GIF (its first frame) as PNG no larger than `maxSide` on either side, through FFmpeg. */
export function stillImageToPng(
  bytes: Uint8Array,
  mediaType: StillImageType,
  options: StillImageOptions & { readonly maxSide: number },
): Promise<Uint8Array | undefined> {
  return stillImage(bytes, mediaType, { ...options, format: "png" });
}

/**
 * A picture larger than a model takes, shrunk until it fits `MODEL_IMAGE_MAX_BYTES`: a JPEG stays JPEG, anything else
 * tries PNG (keeping transparency) before JPEG, at each of the longest sides in turn; an animated one shows its first
 * frame. The bytes as given when they already fit; undefined when FFmpeg is missing or nothing fits in time.
 */
export async function fitImageForModel(
  bytes: Uint8Array,
  mediaType: string,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
): Promise<{ readonly bytes: Uint8Array; readonly mediaType: "image/png" | "image/jpeg" | StillImageType } | undefined> {
  if (!(mediaType in DEMUXERS)) return undefined;
  const type = mediaType as StillImageType;
  if (bytes.byteLength <= MODEL_IMAGE_MAX_BYTES) return { bytes, mediaType: type };
  const formats: readonly ("png" | "jpeg")[] = type === "image/jpeg" ? ["jpeg"] : ["png", "jpeg"];
  const timeoutMs = options.timeoutMs ?? IMAGE_FIT_TIMEOUT_MS;
  // One time budget for all the attempts together.
  const expired = new AbortController();
  const timer = setTimeout(() => expired.abort(), timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, expired.signal]) : expired.signal;
  try {
    for (const maxSide of FIT_SIDES) {
      for (const format of formats) {
        if (signal.aborted) return undefined;
        const fitted = await stillImage(bytes, type, { maxBytes: MODEL_IMAGE_MAX_BYTES, timeoutMs, signal, maxSide, format });
        if (fitted) return { bytes: fitted, mediaType: format === "png" ? "image/png" : "image/jpeg" };
      }
    }
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function stillImage(
  bytes: Uint8Array,
  mediaType: StillImageType,
  { maxBytes, timeoutMs, signal, maxSide, format }: StillImageOptions & { readonly maxSide: number; readonly format: "png" | "jpeg" },
): Promise<Uint8Array | undefined> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(undefined);
    const child = spawn(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-f",
        DEMUXERS[mediaType],
        "-i",
        "pipe:0",
        "-frames:v",
        "1",
        "-vf",
        `scale='min(${maxSide},iw)':'min(${maxSide},ih)':force_original_aspect_ratio=decrease`,
        "-f",
        "image2pipe",
        ...(format === "png" ? ["-c:v", "png"] : ["-c:v", "mjpeg", "-q:v", "3", "-pix_fmt", "yuvj420p"]),
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: Uint8Array | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(value);
    };
    function stop() {
      child.kill("SIGKILL");
      finish(undefined);
    }
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    child.on("error", () => finish(undefined));
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) return stop();
      chunks.push(chunk);
    });
    child.on("close", (code) => finish(code === 0 && total > 0 ? new Uint8Array(Buffer.concat(chunks, total)) : undefined));
    child.stdin.end(bytes);
  });
}
