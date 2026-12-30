const SECRET_NAME = /key|token|secret|pass|credential|cookie|authorization/i;
const KEY_PREFIXES = /\b(?:sk-|gh[pousr]_|github_pat_|AIza|xox[abpr]-|tvly-)[\w-]{6,}|\bA(?:KIA|SIA)[A-Z0-9]{16}\b/g;
/** A signed token by itself: header, payload and signature, the first two JSON objects in base64. */
const JWT = /\beyJ[\w-]+\.eyJ[\w-]+\.[\w-]*/g;
const PRIVATE_KEY = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY-----|$)/g;
/** A cookie header holds several values up to the end of its line. */
const COOKIE_HEADER = /\b((?:set-)?cookie:[ \t]*)[^\r\n"']+/gi;
/** Addresses whose path is the credential: whoever has it can post there. */
const WEBHOOK_PATH = /(hooks\.slack\.com\/services\/|discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\/|api\.telegram\.org\/(?:file\/)?bot)[\w:%/-]+/gi;

const KEY_VALUE =
  /((?:["']?(?:password|passwd|secret|token|api[-_]?key|access[-_]?key|credential|authorization|cookie|private[-_]?key)["']?)\s*[:=]\s*)(?!(?:Bearer|Basic)\s)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&}\]]+)/gi;

const AUTH_SCHEME = /\b(Bearer|Basic)\s+[^\s,;"']+/gi;
const URL_TEXT = /https?:\/\/[^\s<>"']+/gi;
/** A value shorter than this is no credential; replacing it literally would mask every word or number it occurs in. */
const MIN_SECRET_LENGTH = 6;
const registered = new Set<string>();
let cached: { key: string; pattern?: RegExp } | undefined;

/**
 * Removes credentials from text before a model, a user or a log sees it.
 *
 * Removed: registered secrets (from config), values of secret-named environment variables (each also JSON-escaped and
 * URI-encoded), bearer/basic credentials, well-known key prefixes, signed tokens, private keys, cookie headers,
 * `key=value` secrets, URL credentials, queries and fragments, and the paths of known webhooks.
 */
export function redact(text: string): string {
  const pattern = knownSecrets();
  const result = pattern ? text.replace(pattern, "[redacted]") : text;
  return result
    .replace(PRIVATE_KEY, "[redacted]")
    .replace(COOKIE_HEADER, "$1[redacted]")
    .replace(JWT, "[redacted]")
    .replace(AUTH_SCHEME, "$1 [redacted]")
    .replace(KEY_PREFIXES, "[redacted]")
    .replace(KEY_VALUE, "$1[redacted]")
    .replace(URL_TEXT, (raw) => safeURL(raw).replace(WEBHOOK_PATH, "$1[redacted]") || "[redacted URL]");
}

/** Secrets loaded from config, so `redact` removes them even when they look like ordinary text. */
export function registerSecret(value: string): void {
  if (value.length >= MIN_SECRET_LENGTH) registered.add(value);
}

/** A URL without credentials, query or fragment; empty when the text is not a URL. */
export function safeURL(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "";
  }
}

function knownSecrets(): RegExp | undefined {
  const values = new Set(registered);
  for (const [name, value] of Object.entries(process.env)) if (value && value.length >= MIN_SECRET_LENGTH && SECRET_NAME.test(name)) values.add(value);
  const key = [...values].sort().join("\0");
  if (cached?.key === key) return cached.pattern;
  const variants = new Set<string>();
  for (const value of values) {
    variants.add(value);
    variants.add(JSON.stringify(value).slice(1, -1));
    try {
      variants.add(encodeURIComponent(value));
    } catch {
      // A lone surrogate still matches literally.
    }
  }
  // One pass, longest first, so a short secret cannot match inside an inserted marker.
  const source = [...variants]
    .sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  cached = { key, pattern: source ? new RegExp(source, "g") : undefined };
  return cached.pattern;
}
