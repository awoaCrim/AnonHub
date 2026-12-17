import { AppError, stripInvisible, withoutTracking } from "@yesimbot/foundation";

import { modelText, SEARCH_ERRORS } from "./errors.js";
import type { ImageSearchCandidate, SearchResult } from "./types.js";

export const MAX_IMAGE_CANDIDATES = 8;

/** Timeout for search/extract requests and the complete reference-image download. */
export const REQUEST_TIMEOUT_MS = 10_000;

/** Result count used when a search call does not pass `limit`. */
const DEFAULT_RESULT_LIMIT = 5;

/** Upper bound for a search call's `limit`; image candidates are additionally capped by `MAX_IMAGE_CANDIDATES`. */
const MAX_RESULT_LIMIT = 20;

const MAX_IMAGE_TEXT_LENGTH = 300;

export interface ImageCandidateSource {
  readonly imageUrl: unknown;
  readonly sourcePageUrl?: unknown;
  readonly title?: unknown;
  readonly description?: unknown;
}

export function clampLimit(value: number | undefined): number {
  const limit = value ?? DEFAULT_RESULT_LIMIT;
  return Math.max(1, Math.min(limit, MAX_RESULT_LIMIT));
}

export function compileBlacklist(patterns: readonly string[] | undefined): RegExp[] {
  if (!patterns?.length) return [];

  return patterns.map((pattern) => {
    try {
      return new RegExp(pattern);
    } catch (error) {
      throw new AppError(SEARCH_ERRORS.search_blacklist_invalid, { effect: "none", detail: pattern, cause: error });
    }
  });
}

export function isBlockedUrl(url: string, blacklist: readonly RegExp[]): boolean {
  return blacklist.some((pattern) => pattern.test(url));
}

export function filterBlockedResults<T extends { url: string }>(results: readonly T[], blacklist: readonly RegExp[]): T[] {
  if (blacklist.length === 0) return [...results];
  return results.filter((result) => !isBlockedUrl(result.url, blacklist));
}

export function dedupeByUrl<T extends { url: string }>(results: readonly T[]): T[] {
  const seen = new Set<string>();
  const deduped: T[] = [];

  for (const result of results) {
    let key = result.url;
    try {
      key = new URL(result.url).href;
    } catch {
      // Keep the raw URL as the dedupe key when URL parsing fails.
    }

    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(result);
  }

  return deduped;
}

export function normalizeUrlList(urls: readonly string[], maxUrls: number): Array<{ url: string } | { url: string; error: string }> {
  const seen = new Set<string>();
  const results: Array<{ url: string } | { url: string; error: string }> = [];

  for (const raw of urls) {
    if (results.length >= maxUrls) break;

    const trimmed = raw.trim();
    if (!trimmed) continue;

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      results.push({ url: trimmed, error: modelText("search_url_invalid") });
      continue;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      results.push({ url: trimmed, error: modelText("search_url_invalid") });
      continue;
    }

    const normalized = parsed.href;
    if (seen.has(normalized)) continue;

    seen.add(normalized);
    results.push({ url: normalized });
  }

  return results;
}

export function normalizeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096) return undefined;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username || parsed.password) return undefined;
    parsed.hash = "";
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function normalizeImageCandidates(
  entries: readonly ImageCandidateSource[],
  options: { readonly blacklist?: readonly RegExp[]; readonly limit: number },
): ImageSearchCandidate[] {
  const blacklist = options.blacklist ?? [];
  const seen = new Set<string>();
  const candidates: ImageSearchCandidate[] = [];

  for (const entry of entries) {
    if (candidates.length >= options.limit) break;

    const imageUrl = normalizeHttpUrl(entry.imageUrl);
    if (!imageUrl || seen.has(imageUrl)) continue;

    const sourcePageUrl = normalizeHttpUrl(entry.sourcePageUrl);
    if (isBlockedUrl(imageUrl, blacklist) || (sourcePageUrl && isBlockedUrl(sourcePageUrl, blacklist))) continue;

    seen.add(imageUrl);
    const title = normalizeCandidateText(entry.title);
    const description = normalizeCandidateText(entry.description);
    candidates.push({
      imageUrl,
      ...(sourcePageUrl ? { sourcePageUrl } : {}),
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
    });
  }

  return candidates;
}

/** A search result as the model reads it: no score, no title that only repeats the URL, no tracking in the URL, one-line snippet. */
export function tidyResult(result: { title?: string; url: string; snippet?: string; metadata?: unknown }): SearchResult {
  const url = withoutTracking(result.url.trim());
  const title = stripInvisible(result.title ?? "")
    .replace(/\s+/g, " ")
    .trim();
  const snippet = stripInvisible(result.snippet ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return {
    ...(title && title !== url && title !== result.url.trim() ? { title } : {}),
    url,
    snippet,
    ...(result.metadata && Object.keys(result.metadata).length ? { metadata: result.metadata } : {}),
  };
}

/**
 * Page text with only clear noise taken out: invisible padding, whitespace-only lines and blank runs, images without a
 * description, links that stay on the site or inside the page (kept as their text), tracking in absolute link URLs, and a
 * line repeated right after itself. Lines of fenced code are kept as they are. Nothing is dropped by guessing what the main text is.
 */
export function cleanPageText(text: string): string {
  const out: string[] = [];
  let fenced = false;
  let previous = "";
  for (const raw of stripInvisible(text.replace(/\r\n?/g, "\n")).split("\n")) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      out.push(raw.trimEnd());
      continue;
    }
    if (fenced) {
      out.push(raw);
      continue;
    }
    const line = raw
      .replace(/!\[\s*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\((?:\/(?!\/)|#)[^)]*\)/g, "$1")
      .replace(/\]\((https?:\/\/[^)\s]+)/g, (_whole, url: string) => `](${withoutTracking(url)}`)
      .replace(/[ \t]+/g, " ")
      .trim();
    if (line && line === previous && line.length >= 4) continue;
    if (line) previous = line;
    out.push(line);
  }
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeCandidateText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_IMAGE_TEXT_LENGTH ? `${trimmed.slice(0, MAX_IMAGE_TEXT_LENGTH)}…` : trimmed;
}
