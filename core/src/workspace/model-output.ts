/** Keys that carry the device's own JSON as a string; they are parsed so the model reads one level of JSON, not one escaped inside another. */
const JSON_TEXT_KEYS = new Set(["text"]);

/** Bookkeeping the model never acts on: the protocol version of an envelope, the mechanism behind a step, how a screenshot reached the model, where the console finds it. */
const NOISE_KEYS = new Set(["mechanism", "imageMode", "durationMs", "picture"]);

/**
 * A computer_browser / computer_ui result as the model reads it: JSON strings nested inside the receipt (`text`)
 * become objects, and internal bookkeeping is dropped. Everything the model passes back or recovers from (status,
 * isError, ids, refs, coordinates, sizes, recovery, completed, failedAt) stays.
 */
export function compactDeviceOutput(value: unknown, depth = 0): unknown {
  if (Array.isArray(value)) return value.map((item) => compactDeviceOutput(item, depth));
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  const envelope = entries.some(([key]) => key === "ok") && entries.some(([key]) => key === "command");
  for (const [key, item] of entries) {
    if (NOISE_KEYS.has(key)) continue;
    if (key === "version" && envelope) continue;
    if (key === "scale" && item === 1) continue;
    // A page's body text is page content, not the device's JSON.
    if (key === "page") result[key] = item;
    else if (JSON_TEXT_KEYS.has(key) && typeof item === "string" && depth < 4) result[key] = parsedText(item, depth + 1);
    else result[key] = compactDeviceOutput(item, depth);
  }
  return result;
}

function parsedText(text: string, depth: number): unknown {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return text;
  try {
    return compactDeviceOutput(JSON.parse(trimmed), depth);
  } catch {
    // A batch of desktop commands answers one JSON line per command.
    const lines = trimmed.split("\n").filter((line) => line.trim());
    try {
      return lines.length > 1 ? lines.map((line) => compactDeviceOutput(JSON.parse(line), depth)) : text;
    } catch {
      return text;
    }
  }
}
