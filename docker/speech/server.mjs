import http from "node:http";
import { pathToFileURL } from "node:url";

import { SpeechError, loadRecognizer, transcribe } from "./speech.mjs";

/** The largest request, as OpenAI's transcription API takes. */
const MAX_BYTES = 25 * 1024 * 1024;

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(body));
}

/** The `file` of a multipart form. */
async function readAudio(request) {
  if (!request.headers["content-type"]?.toLowerCase().startsWith("multipart/form-data")) throw new SpeechError("invalid_content_type", 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new SpeechError("audio_too_large", 413);
    chunks.push(chunk);
  }
  const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": request.headers["content-type"] } }).formData().catch((error) => {
    console.error("form could not be read:", error);
    throw new SpeechError("invalid_form");
  });
  const file = form.get("file");
  if (!(file instanceof Blob) || !file.size) throw new SpeechError("missing_file");
  return Buffer.from(await file.arrayBuffer());
}

/** OpenAI's `POST /v1/audio/transcriptions`: a multipart `file` in, `{ text }` out. One recording at a time, in order. */
export function createServer(transcribe) {
  let last = Promise.resolve();
  return http.createServer(async (request, response) => {
    if (request.url === "/health" && request.method === "GET") return json(response, 200, { ok: true });
    if (request.url !== "/v1/audio/transcriptions" || request.method !== "POST") return json(response, 404, { error: { message: "not_found" } });
    try {
      const audio = await readAudio(request);
      const turn = last.then(() => transcribe(audio));
      last = turn.catch(() => {});
      json(response, 200, { text: await turn });
    } catch (error) {
      const known = error instanceof SpeechError;
      if (!known) console.error("transcription failed:", error);
      json(response, known ? error.status : 500, { error: { message: known ? error.message : "transcription_failed" } });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const recognize = await loadRecognizer();
  const server = createServer((audio) => transcribe(recognize, audio));
  server.listen(Number(process.env.PORT || 8080));
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => server.close(() => process.exit(0)));
}
