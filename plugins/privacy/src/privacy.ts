import { logger } from "@yesimbot/foundation";

import type { Config, PersonalKind } from "./config.js";
import type { Guard } from "./guard.js";
import { Masker } from "./masker.js";
import { findByRules, type RuleOptions, type Span } from "./rules.js";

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

/** What a request's texts get masked by, and the masker that puts values back in what the model answers. */
export class Privacy {
  readonly masker: Masker;
  private readonly rules: RuleOptions;
  private readonly guard?: Guard;
  private readonly minScore: number;
  private readonly modelLabels: ReadonlySet<string>;

  constructor(config: Config, masker: Masker, guard?: Guard) {
    this.masker = masker;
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
    if (masked) log.debug("privacy.masked", { texts: masked, known: this.masker.size });
    return out;
  }

  private async find(text: string): Promise<Span[]> {
    const spans = findByRules(text, this.rules);
    if (this.guard && this.modelLabels.size) {
      // Throws when the model cannot look at the text: the request is not sent.
      for (const find of await this.guard.find(text))
        if (find.score >= this.minScore && this.modelLabels.has(find.label))
          spans.push({ start: find.start, end: find.end, kind: MODEL_LABELS[find.label]!.kind });
    }
    return spans;
  }
}
