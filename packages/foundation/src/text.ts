import { stripVTControlCharacters } from "node:util";

/** Runs of the same line longer than this are cut to the first one and a count. */
const REPEAT_KEPT = 2;

/** Characters that print nothing: zero-width spaces and joiners, the BOM, soft hyphens and the padding mail templates stuff into previews. */
const INVISIBLE = "\\u00ad\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5\\u180e\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u206f\\u3164\\ufeff\\uffa0";

/** A stretch of invisible characters with the spaces between them: padding becomes one space, a lone joiner nothing. */
const INVISIBLE_RUN = new RegExp(`(?:[ \\t]*[${INVISIBLE}]+)+[ \\t]*`, "g");

/** Query parameters that only say where a link was shared or clicked from. */
const TRACKING =
  /^(utm_\w+|spm|spm_id_from|vd_source|share_source|share_medium|share_plat|share_session_id|share_tag|from_spmid|unique_k|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref_src|ref_url|si|_hsenc|_hsmi|xsec_source)$/i;

/**
 * Terminal output as a person would see it on screen: colour and cursor codes removed, a line rewritten with `\r`
 * (progress bars, spinners) kept as its last state, trailing spaces dropped, and a line repeated many times in a row
 * kept once with the count.
 */
export function cleanTerminalText(text: string): string {
  const lines = stripVTControlCharacters(text)
    .replace(/\r+\n/g, "\n")
    .split("\n")
    .map((line) => {
      const shown = line.includes("\r")
        ? (line
            .split("\r")
            .filter((part) => part.trim() !== "")
            .pop() ?? "")
        : line;
      return shown.trimEnd();
    });
  const kept: string[] = [];
  for (let index = 0; index < lines.length;) {
    let end = index + 1;
    while (end < lines.length && lines[end] === lines[index]) end++;
    const run = end - index;
    if (run > REPEAT_KEPT && lines[index] !== "") kept.push(lines[index]!, `（上一行又重复了 ${run - 1} 次）`);
    else kept.push(...lines.slice(index, end).slice(0, lines[index] === "" ? 1 : run));
    index = end;
  }
  return kept.join("\n");
}

/** Text without the characters that print nothing. The spaces padding put between them close up to one; other spacing (indentation, code) is kept. */
export function stripInvisible(text: string): string {
  return text.replace(INVISIBLE_RUN, (run) => (/[ \t]/.test(run) ? " " : ""));
}

/** A URL without the parameters that only track who shared or clicked it; anything that is not an http(s) URL is returned as it is. */
export function withoutTracking(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return url;
  const names = [...parsed.searchParams.keys()];
  if (!names.some((name) => TRACKING.test(name))) return url;
  for (const name of names) if (TRACKING.test(name)) parsed.searchParams.delete(name);
  return parsed.toString();
}
