/** Credentials: well-known key shapes, private keys, auth headers, URL passwords and `password = …` assignments. */
const SECRET_RULES: readonly Rule[] = [
  { kind: "PRIVATE_KEY", pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]+?-----END (?:[A-Z]+ )*PRIVATE KEY-----/g },
  {
    kind: "API_KEY",
    pattern:
      /(?<![\w-])(?:sk-ant-[\w-]{20,}|sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{40,}|glpat-[\w-]{20,}|xox[abpr]-[\w-]{10,}|AIza[\w-]{35}|AKIA[0-9A-Z]{16}|tvly-[\w-]{20,}|hf_[A-Za-z0-9]{30,}|r8_[A-Za-z0-9]{30,})(?![\w-])/g,
  },
  { kind: "TOKEN", pattern: /(?<![\w-])eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}(?![\w-])/g },
  { kind: "TOKEN", pattern: /\b(?:Bearer|Basic|Token)\s+(?<v>[A-Za-z0-9._~+/=-]{16,})/g },
  { kind: "PASSWORD", pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:(?<v>[^\s@/]{3,})@/gi },
  // A cookie header, or a tool's JSON of one: every value in it, whatever the site calls it.
  { kind: "COOKIE", pattern: /\b(?:set-)?cookie["']?\s*[:=]\s*["']?(?<v>[\w.-]+=[^\s"',;]{6,}(?:;\s*[\w.-]+=[^\s"',;]+)*)/gi },
  // Said without a colon: 「密码 Abc12345」. Only a value with a digit, so 「密码 manager」 stays.
  { kind: "PASSWORD", pattern: /(?:密码|口令|密钥|令牌)[ \t]+(?<v>(?=[!-~]*\d)[!-~]{6,})/g },
  {
    kind: "PASSWORD",
    pattern:
      /(?:\b(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|(?:access|refresh|auth|id|session|csrf|xsrf)[_-]?token|private[_-]?key)\b|密码|口令|密钥|令牌)\\*["']?\s*(?:[:=：]|是|为)\s*\\*["']?(?<v>(?:[^\s"'`,;，。；)}\]\\]|\\(?!\\*["'])){6,})/gi,
    // Not a reference to where the secret is (`process.env.TOKEN`, `config.apiKey`), a template or a type.
    ok: (value) => !PLACEHOLDER_WORDS.has(value.toLowerCase()) && !/^[{<$%]/.test(value) && !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+(?:\(\))?$/.test(value),
  },
];

/** What an assignment's right side often is in code and docs rather than a secret. */
const PLACEHOLDER_WORDS = new Set(["string", "number", "boolean", "undefined", "required", "optional", "password", "******", "xxxxxx"]);

/** Personal data rules can find on their own; the local model finds these and the rest. */
const PERSONAL_RULES: Readonly<Record<string, Rule>> = {
  email: { kind: "EMAIL", pattern: /(?<![\w.+-])[\w.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![\w-])/g },
  phone: { kind: "PHONE", pattern: /(?<![\d+])(?:\+?86[- ]?)?1[3-9]\d(?:[- ]?\d{4}){2}(?!\d)/g },
  id_card: { kind: "ID_CARD", pattern: /(?<![\dXx])[1-9]\d{16}[\dXx](?![\dXx])/g, ok: idCardChecksum },
  bank_card: {
    kind: "BANK_CARD",
    pattern: /(?<![\d-])(?:\d{16,19}|\d{4}(?:[ -]\d{4}){3}(?:[ -]?\d{1,3})?)(?![\d-])/g,
    ok: (value) => luhn(value.replace(/\D/g, "")),
  },
};

/** A value to mask: `text.slice(start, end)`, of `kind` (the placeholder's name, e.g. `API_KEY`). */
export interface Span {
  readonly start: number;
  readonly end: number;
  readonly kind: string;
}

export interface RuleOptions {
  readonly secrets: boolean;
  readonly personal: ReadonlySet<string>;
  /** Always masked, wherever they occur. */
  readonly words: readonly string[];
}

interface Rule {
  readonly kind: string;
  /** Global; the value is the group named `v` when the pattern has one, else the whole match. */
  readonly pattern: RegExp;
  readonly ok?: (value: string) => boolean;
}

/** The values the rules find in `text`, in no particular order (overlaps are settled when masking). */
export function findByRules(text: string, options: RuleOptions): Span[] {
  const rules = [
    ...(options.secrets ? SECRET_RULES : []),
    ...Object.entries(PERSONAL_RULES).flatMap(([kind, rule]) => (options.personal.has(kind) ? [rule] : [])),
  ];
  const spans: Span[] = [];
  for (const rule of rules) {
    for (const match of text.matchAll(rule.pattern)) {
      const value = match.groups?.v ?? match[0];
      if (rule.ok && !rule.ok(value)) continue;
      const start = match.index + (match.groups?.v === undefined ? 0 : match[0].lastIndexOf(value));
      spans.push({ start, end: start + value.length, kind: rule.kind });
    }
  }
  for (const word of options.words) {
    for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + word.length)) spans.push({ start: at, end: at + word.length, kind: "WORD" });
  }
  return spans;
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) digit = digit * 2 > 9 ? digit * 2 - 9 : digit * 2;
    sum += digit;
  }
  return sum % 10 === 0;
}

/** GB 11643: the 18th character checks the first 17 (ISO 7064 MOD 11-2). */
function idCardChecksum(value: string): boolean {
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const sum = weights.reduce((total, weight, i) => total + weight * Number(value[i]), 0);
  return "10X98765432"[sum % 11] === value[17]!.toUpperCase();
}
