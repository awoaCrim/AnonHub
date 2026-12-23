import { createHmac } from "node:crypto";

import { systemClock, type Clock } from "@yesimbot/foundation";

import type { Span } from "./rules.js";

/** `{{EMAIL_k3v9x2mq}}`: the kind, then 8 (or, after a clash, 16) base32 characters of a keyed hash of the value. */
export const PLACEHOLDER = /\{\{[A-Z][A-Z_]*_[a-z2-7]{8}(?:[a-z2-7]{8})?\}\}/g;

/** How long a value is kept after it was last masked, whatever the limit: longer than any model call takes. */
export const KEEP_MS = 60 * 60 * 1000;

/** The start of a placeholder a stream may finish in its next piece. */
const PARTIAL = /\{(?:\{[A-Z_]*[a-z2-7]*\}?)?$/;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * Swaps values for placeholders on the way to a model and back on the way out (magpie's internal/redact). A value has
 * the same placeholder every time (a keyed hash of it), so a conversation reads the same turn after turn and a
 * provider's prompt cache stays good; one placeholder is never two values. Values live in memory only, as requests
 * bring them: every request carries the real conversation, so a restart loses nothing.
 *
 * A value masked once is masked wherever a later request has it, whatever is around it: the model writes about a
 * placeholder in words no rule knows, and the next request sends that text back with the value in it. Only a value that
 * is a plain number or word must stand alone there: a longer number or word that happens to hold it is another one.
 */
export class Masker {
  private readonly key: Uint8Array;
  private readonly limit: number;
  /** value → placeholder, oldest first (a value used again moves to the end). */
  private readonly placeholders = new Map<string, string>();
  /** When each value was last masked. */
  private readonly usedAt = new Map<string, number>();
  private readonly clock: Clock;
  private readonly values = new Map<string, string>();
  /** Known values by their first two characters, longest first; rebuilt when values change. */
  private index?: Map<string, string[]>;

  /**
   * `limit` is how many values are kept once they have gone unused for {@link KEEP_MS}; one used since is always kept,
   * as a request under way may still answer with its placeholder (production, 2026-12-20: a busy host forgot the values
   * of answers still streaming, and their placeholders reached the tools as they were).
   */
  constructor(key: Uint8Array, limit = 20_000, clock: Clock = systemClock()) {
    this.key = key;
    this.limit = limit;
    this.clock = clock;
  }

  get size(): number {
    return this.placeholders.size;
  }

  /** The value's placeholder, kept from now on unless `keep` is false (a preview: the same placeholder, nothing remembered). */
  placeholder(kind: string, value: string, keep = true): string {
    const known = this.placeholders.get(value);
    if (known && !keep) return known;
    if (known) {
      this.placeholders.delete(value);
      this.placeholders.set(value, known);
      this.usedAt.set(value, this.clock.now());
      return known;
    }
    const digest = createHmac("sha256", this.key).update(value).digest();
    let placeholder = `{{${kind}_${base32(digest, 8)}}}`;
    if (this.values.has(placeholder)) placeholder = `{{${kind}_${base32(digest, 16)}}}`;
    if (!keep) return placeholder;
    this.placeholders.set(value, placeholder);
    this.values.set(placeholder, value);
    this.usedAt.set(value, this.clock.now());
    this.index = undefined;
    const stale = this.clock.now() - KEEP_MS;
    while (this.placeholders.size > this.limit) {
      const [oldest, gone] = this.placeholders.entries().next().value!;
      if (this.usedAt.get(oldest)! > stale) break;
      this.placeholders.delete(oldest);
      this.usedAt.delete(oldest);
      this.values.delete(gone);
    }
    return placeholder;
  }

  /**
   * `text` with the spans and every known value in it swapped for placeholders; where two overlap, the earlier and then
   * longer one wins. `keep` false masks as a request would without remembering anything (a preview).
   */
  mask(text: string, spans: readonly Span[], keep = true): string {
    const found: Array<{ start: number; end: number; placeholder: string }> = [];
    for (const span of spans)
      if (span.end > span.start) found.push({ ...span, placeholder: this.placeholder(span.kind, text.slice(span.start, span.end), keep) });
    const index = this.knownIndex();
    if (index.size)
      for (let at = 0; at < text.length - 1; at++) {
        const candidates = index.get(text.slice(at, at + 2));
        const value = candidates?.find((candidate) => text.startsWith(candidate, at) && standsAlone(text, at, candidate));
        if (value) {
          found.push({ start: at, end: at + value.length, placeholder: this.placeholder("", value, keep) });
          at += value.length - 1;
        }
      }
    if (!found.length) return text;
    found.sort((a, b) => a.start - b.start || b.end - a.end);
    let out = "",
      at = 0;
    for (const item of found) {
      if (item.start < at) continue;
      out += text.slice(at, item.start) + item.placeholder;
      at = item.end;
    }
    return out + text.slice(at);
  }

  /** `text` with every placeholder this masker made swapped back; `escape` writes a value where it lands (inside a JSON string, say). */
  unmask(text: string, escape: (value: string) => string = (value) => value): string {
    if (!text.includes("{{")) return text;
    return text.replace(PLACEHOLDER, (placeholder) => {
      const value = this.values.get(placeholder);
      return value === undefined ? placeholder : escape(value);
    });
  }

  private knownIndex(): Map<string, string[]> {
    if (this.index) return this.index;
    const index = new Map<string, string[]>();
    for (const value of this.placeholders.keys()) {
      if (value.length < 2) continue;
      const head = value.slice(0, 2);
      const list = index.get(head);
      if (list) list.push(value);
      else index.set(head, [value]);
    }
    for (const list of index.values()) list.sort((a, b) => b.length - a.length);
    this.index = index;
    return index;
  }
}

function standsAlone(text: string, at: number, value: string): boolean {
  const before = text.slice(Math.max(0, at - 2), at);
  const after = text.slice(at + value.length, at + value.length + 2);
  // Numbers, IP addresses, phone and card numbers.
  if (/^[\d.\s:+()-]+$/.test(value)) return !/(?:\d|\d\.)$/.test(before) && !/^(?:\d|\.\d)/.test(after);
  if (/^[A-Za-z]+$/.test(value)) return !/[A-Za-z0-9_]$/.test(before) && !/^[A-Za-z0-9_]/.test(after);
  return true;
}

/** How many characters at the end of `text` may be the start of a placeholder: a stream holds them until the next piece. */
export function pendingTail(text: string): number {
  const tail = text.slice(-40);
  const match = PARTIAL.exec(tail);
  return match ? tail.length - match.index : 0;
}

/** A value written inside a JSON string. */
export const jsonEscape = (value: string): string => JSON.stringify(value).slice(1, -1);

function base32(bytes: Uint8Array, length: number): string {
  let out = "",
    buffer = 0,
    bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < length) {
      out += BASE32[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= length) break;
    buffer &= (1 << bits) - 1;
  }
  return out;
}
