import { errorFields, httpFetch } from "@yesimbot/foundation";

import type { AdminAuth } from "../admin-auth.js";
import type { Host, HttpContext } from "../host.js";
import { log } from "../log.js";
import { readRaw } from "./chat-uploads.js";

/** Answered by the website itself, for members too: their runtimes sit on networks that do not reach the service. */
export const SPEECH_PATH = "/yesimbot/api/v1/speech";

/** The largest recording, as OpenAI's transcription API takes: over two hours of the app's Opus. */
export const RECORDING_MAX_BYTES = 25 * 1024 * 1024;

const TIMEOUT_MS = 5 * 60_000;

/**
 * Speech to text for the message box: a recording in, its words out. The service is any that speaks OpenAI's
 * `POST /v1/audio/transcriptions` (`docker/speech` is one); without an endpoint the app shows no mic. Nothing is kept.
 */
export function installSpeech(ctx: Host, auth: AdminAuth, endpoint: string): void {
  ctx.server.get(SPEECH_PATH, (http) => {
    if (signedIn(http, auth)) http.body = { available: !!endpoint };
  });
  ctx.server.post(SPEECH_PATH, async (http) => {
    if (!signedIn(http, auth)) return;
    if (!auth.sameOrigin(http)) return fail(http, 403, "same_origin_required");
    if (!endpoint) return fail(http, 404, "speech_unavailable");
    let recording: Buffer;
    try {
      recording = await readRaw(http, RECORDING_MAX_BYTES);
    } catch (error) {
      return error instanceof Error && error.message === "upload_client_limit" ? fail(http, 413, "recording_too_large") : fail(http, 400, "invalid_recording");
    }
    if (!recording.length) return fail(http, 400, "invalid_recording");
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(recording)]), "recording");
    try {
      const response = await httpFetch(endpoint, { purpose: "internal", method: "POST", body: form, timeoutMs: TIMEOUT_MS, maxBytes: 1024 * 1024 });
      const answer = (await response.json()) as { text?: unknown };
      if (!response.ok || typeof answer.text !== "string") throw new Error(`speech service answered ${response.status}: ${JSON.stringify(answer)}`);
      http.body = { text: answer.text };
    } catch (error) {
      log.warn("console.speech_failed", { ...errorFields(error) });
      fail(http, 502, "speech_failed");
    }
  });
}

function signedIn(http: HttpContext, auth: AdminAuth): boolean {
  http.set("Cache-Control", "private, no-store");
  if (auth.sessionFromCookie(http.get("cookie"))) return true;
  fail(http, 401, "login_required");
  return false;
}

function fail(http: HttpContext, status: number, message: string): void {
  http.status = status;
  http.body = { message };
}
