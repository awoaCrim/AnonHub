import { errorFields, httpFetch, isPublicAddress, logger } from "@yesimbot/foundation";

import type { RenderConfig } from "./config.js";

const log = logger("yesimbot.search-service");

/** Rendering runs a real browser behind the endpoint; it is slower than an extract call. */
const RENDER_TIMEOUT_MS = 45_000;
const MAX_RENDER_BYTES = 2 * 1024 * 1024;
/** Fewer non-whitespace characters than this count as "no meaningful content": an empty page, a script shell or a login wall. */
const THIN_CONTENT_CHARS = 200;

export interface PageRenderer {
  /** The page's text after scripts have run, or undefined when it could not be rendered or came back empty. */
  render(url: string): Promise<string | undefined>;
}

export function isThinContent(content: string | undefined): boolean {
  return (content?.replace(/\s+/g, "").length ?? 0) < THIN_CONTENT_CHARS;
}

/** The renderer fetches the page from its own network, so private targets are refused here before the URL leaves. */
export function isRenderableUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (/^[0-9.]+$/.test(host) || host.includes(":")) return isPublicAddress(host);
  return host.includes(".") && !/\.(local|localhost|internal|lan|home|corp)$/.test(host);
}

/**
 * A Reader-style service: `GET <endpoint><page URL>` answers the rendered page as plain text (r.jina.ai and
 * compatible, self-hosted ones). Failures are logged and answered as "no text"; the caller keeps what it had.
 */
export function createPageRenderer(config: RenderConfig | undefined): PageRenderer | undefined {
  const endpoint = config?.endpoint?.trim();
  if (!endpoint) return undefined;
  const apiKey = config?.apiKey?.trim();
  return {
    async render(url) {
      if (!isRenderableUrl(url)) return undefined;
      try {
        const response = await httpFetch(endpoint + url, {
          purpose: "public",
          headers: { Accept: "text/plain", "X-Return-Format": "text", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
          timeoutMs: RENDER_TIMEOUT_MS,
          maxBytes: MAX_RENDER_BYTES,
        });
        if (!response.ok) {
          await response.cancel().catch((error: unknown) => log.warn("render.cancel_failed", { ...errorFields(error) }));
          log.info("render.rejected", { status: response.status });
          return undefined;
        }
        const text = (await response.text()).trim();
        return text || undefined;
      } catch (error) {
        log.warn("render.failed", { ...errorFields(error) });
        return undefined;
      }
    },
  };
}
