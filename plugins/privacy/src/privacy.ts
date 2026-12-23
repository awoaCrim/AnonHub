import { logger, type Clock } from "@yesimbot/foundation";

import type { Config, PersonalKind } from "./config.js";
import type { Guard } from "./guard.js";
import { Masker, PLACEHOLDER } from "./masker.js";
import { findByRules, PLAUSIBLE, type RuleOptions, type Span } from "./rules.js";

const log = logger("privacy");

/** The model's labels: the placeholder kind, and what switches it on (`secrets`, or one of the personal kinds). */
const MODEL_LABELS: Readonly<Record<string, { kind: string; on: PersonalKind | "secrets" }>> = {
  common_secret: { kind: "SECRET", on: "secrets" },
  private_person: { kind: "NAME", on: "name" },
  phone: { kind: "PHONE", on: "phone" },
  email: { kind: "EMAIL", on: "email" },
  private_address: { kind: "ADDRESS", on: "address" },
  private_date: { kind: "DATE", on: "date" },
  account: { kind: "ACCOUNT", on: "account" },
  payment_card: { kind: "BANK_CARD", on: "bank_card" },
  ip_address: { kind: "IP", on: "ip" },
  url: { kind: "URL", on: "url" },
};

/** What the settings page calls each placeholder kind. */
const KIND_LABELS: Readonly<Record<string, string>> = {
  API_KEY: "密钥",
  SECRET: "密钥",
  PRIVATE_KEY: "私钥",
  TOKEN: "令牌",
  COOKIE: "Cookie",
  PASSWORD: "密码",
  EMAIL: "邮箱",
  PHONE: "手机号",
  ID_CARD: "身份证号",
  BANK_CARD: "银行卡号",
  NAME: "人名",
  ADDRESS: "地址",
  DATE: "个人日期",
  ACCOUNT: "账号",
  IP: "IP 地址",
  URL: "网址",
  WORD: "自定义词",
};
/** How far back 设置 › 隐私 counts masked values. */
const WINDOW_MS = 24 * 3_600_000;

/** What 设置 › 隐私 shows: the different values masked in the last 24 hours by kind, and the local model's state when it is on. */
export interface PrivacySnapshot {
  readonly masked: ReadonlyArray<{ readonly label: string; readonly count: number }>;
  readonly lastAt?: number;
  readonly model?: { readonly state: "idle" | "loading" | "ready" | "failed"; readonly error?: string };
}

/** What a request's texts get masked by, and the masker that puts values back in what the model answers. */
export class Privacy {
  readonly masker: Masker;
  private readonly rules: RuleOptions;
  private readonly guard?: Guard;
  private readonly minScore: number;
  private readonly modelLabels: ReadonlySet<string>;
  private readonly clock: Clock;
  private readonly onMasked?: () => void;
  /** Placeholders sent, each with when it last went out: the different values masked, not every request that carried one again. */
  private readonly seen = new Map<string, number>();
  private lastAt?: number;

  constructor(config: Config, masker: Masker, options: { guard?: Guard; clock: Clock; onMasked?: () => void }) {
    this.masker = masker;
    const { guard } = options;
    this.clock = options.clock;
    this.onMasked = options.onMasked;
    this.rules = { secrets: config.secrets, personal: new Set(config.personal), words: config.words };
    this.guard = guard;
    this.minScore = config.minScore;
    const on = new Set<string>([...config.personal, ...(config.secrets ? ["secrets"] : [])]);
    this.modelLabels = new Set(Object.entries(MODEL_LABELS).flatMap(([label, entry]) => (on.has(entry.on) ? [label] : [])));
  }

  /** Whether anything is switched on at all. */
  get active(): boolean {
    return this.rules.secrets || this.rules.personal.size > 0 || this.rules.words.length > 0;
  }

  /**
   * The texts masked, in order. Every text's values are found first and only then is any text masked, so a value found
   * in one of them is masked in all.
   */
  async maskAll(texts: readonly string[]): Promise<string[]> {
    const spans = await Promise.all(texts.map((text) => this.find(text)));
    for (const [i, list] of spans.entries()) for (const span of list) this.masker.placeholder(span.kind, texts[i]!.slice(span.start, span.end));
    let masked = 0;
    const out = texts.map((text, i) => {
      const result = this.masker.mask(text, spans[i]!);
      if (result !== text) masked++;
      return result;
    });
    if (masked) {
      const now = this.clock.now();
      for (const text of out)
        for (const [placeholder] of text.matchAll(PLACEHOLDER)) if (this.masker.unmask(placeholder) !== placeholder) this.seen.set(placeholder, now);
      this.lastAt = now;
      log.debug("privacy.masked", { texts: masked, known: this.masker.size });
      this.onMasked?.();
    }
    return out;
  }

  /** `text` as a request would send it, with nothing remembered or counted. Throws when the local model cannot look at it. */
  async preview(text: string): Promise<string> {
    return this.masker.mask(text, await this.find(text), false);
  }

  snapshot(): PrivacySnapshot {
    const since = this.clock.now() - WINDOW_MS;
    const counts = new Map<string, number>();
    for (const [placeholder, at] of this.seen) {
      if (at < since) {
        this.seen.delete(placeholder);
        continue;
      }
      const label = KIND_LABELS[/^\{\{([A-Z_]+?)_[a-z2-7]+\}\}$/.exec(placeholder)?.[1] ?? ""] ?? "其他";
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return {
      masked: [...counts].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count),
      ...(this.lastAt !== undefined && this.lastAt >= since ? { lastAt: this.lastAt } : {}),
      ...(this.guard
        ? { model: { state: this.guard.state, ...(this.guard.state === "failed" && this.guard.failure ? { error: this.guard.failure } : {}) } }
        : {}),
    };
  }

  private async find(text: string): Promise<Span[]> {
    const spans = findByRules(text, this.rules);
    if (this.guard && this.modelLabels.size) {
      // Throws when the model cannot look at the text: the request is not sent.
      for (const find of await this.guard.find(text)) {
        if (find.score < this.minScore || !this.modelLabels.has(find.label)) continue;
        const { start, end } = wholeWord(text, find.start, find.end);
        if (PLAUSIBLE[find.label]?.(text.slice(start, end)) ?? true) spans.push({ start, end, kind: MODEL_LABELS[find.label]!.kind });
      }
    }
    return spans;
  }
}

/** The model reads text in pieces of words and may stop inside one: the whole word or number is what it found. */
function wholeWord(text: string, start: number, end: number): { start: number; end: number } {
  const word = /[A-Za-z0-9_]/;
  while (start > 0 && word.test(text[start]!) && word.test(text[start - 1]!)) start--;
  while (end < text.length && word.test(text[end - 1]!) && word.test(text[end]!)) end++;
  return { start, end };
}
