import { chmod, lstat, rm } from "node:fs/promises";
import http from "node:http";
import { pathToFileURL } from "node:url";

import { LIMITS, RenderError, draw, launchBrowser, validateInput } from "./renderer.mjs";

// The page (JSON may escape it up to six times over) and its pictures in base64.
const MAX_REQUEST_BYTES = LIMITS.htmlBytes * 6 + LIMITS.images * Math.ceil(LIMITS.imageBytes / 3) * 4 + 1024;

function json(response, status, body) {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  if (request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw new RenderError("invalid_content_type", 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) throw new RenderError("request_too_large", 413);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RenderError("invalid_json");
  }
}

/**
 * The browser runs only while there is work: the first render starts it and a minute without one closes it. A browser
 * that failed or timed out is closed, and the next render starts a fresh one.
 */
export function createServer({ launch = launchBrowser, render = draw, idleMs = 60_000 } = {}) {
  let busy = false;
  let browser;
  let idle;
  const closeBrowser = () => {
    clearTimeout(idle);
    const current = browser;
    browser = undefined;
    void current?.then((value) => value.close()).catch((error) => console.error("renderer browser could not be closed:", error));
  };
  const acquire = () => {
    clearTimeout(idle);
    if (!browser) {
      const current = launch().then((value) => {
        value.on("disconnected", () => {
          if (browser === current) browser = undefined;
        });
        return value;
      });
      browser = current;
      current.catch(() => {
        if (browser === current) browser = undefined;
      });
    }
    return browser;
  };
  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 5000 }, async (request, response) => {
    if (request.url === "/health" && request.method === "GET")
      return json(response, 200, { ok: true, service: "yesimbot-html-renderer", isolation: "static-no-script-no-network" });
    if (request.url !== "/render" || request.method !== "POST") return json(response, 404, { error: "not_found" });
    if (busy) return json(response, 503, { error: "renderer_busy" });
    busy = true;
    let timer;
    try {
      const document = validateInput(await readJson(request));
      const bytes = await Promise.race([
        acquire().then((value) => render(value, document)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new RenderError("renderer_timeout", 504)), LIMITS.timeoutMs);
        }),
      ]);
      response.writeHead(200, {
        "content-type": "image/png",
        "content-length": bytes.byteLength,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.end(bytes);
    } catch (error) {
      const known = error instanceof RenderError;
      if (!known) console.error("render failed:", error);
      json(response, known ? error.status : 500, { error: known ? error.message : "render_failed" });
      // A timed-out browser may still be working: it goes, and the next render starts another.
      if (known && error.message === "renderer_timeout") closeBrowser();
    } finally {
      clearTimeout(timer);
      busy = false;
      if (browser) idle = setTimeout(closeBrowser, idleMs).unref();
    }
  });
  server.on("close", closeBrowser);
  return server;
}

export async function start(socketPath = process.env.RENDERER_SOCKET || "/run/renderer/http.sock") {
  const previous = await lstat(socketPath).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (previous && !previous.isSocket()) throw new Error("renderer_socket_path_is_not_socket");
  if (previous) await rm(socketPath);
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o660);
  const shutdown = async () => {
    server.close();
    server.closeAllConnections();
    await rm(socketPath, { force: true });
  };
  process.once("SIGTERM", () => {
    void shutdown();
  });
  process.once("SIGINT", () => {
    void shutdown();
  });
  return { server, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
