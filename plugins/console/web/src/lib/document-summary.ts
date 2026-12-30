/** Reading previews only. Editors and writes always keep the original document content. */
export function documentPreview(content: string): string {
  return content
    .split(/\r?\n/)
    .filter(
      (line) =>
        // A code block's fence, with the language on it.
        !/^\s*(?:`{3,}|~{3,})[^`]*$/.test(line) &&
        !/^\s*(?:[-*]\s*)?(?:来源|证据|更新时间|创建时间|source|evidence|compartment|entry[ _-]?id|memory[ _-]?id|channel[ _-]?id)\s*[:：]/i.test(line),
    )
    .map((line) => plainLine(line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)/, "")).trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
/** A line without its Markdown marks: only pairs around words go, not the signs in 2*3*4 or foo__bar; code stays as written. */
function plainLine(line: string): string {
  return line
    .split(/`([^`]+)`/)
    .map((part, index) =>
      index % 2
        ? part
        : part
            .replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, "$1")
            .replace(/(\*\*|~~)(?=\S)(.+?)(?<=\S)\1/g, "$2")
            .replace(/(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/g, "$1")
            .replace(/(?<![\w*])\*(?!\s)([^*]+)(?<!\s)\*(?![\w*])/g, "$1"),
    )
    .join("");
}
/** The first line that says something. */
export function firstLine(content: string): string {
  return content.split(/\r?\n/).map(documentPreview).find(Boolean) ?? "";
}
/** Characters as a reader counts them: an emoji of several code points is one. */
const characters = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function documentTitle(content: string): string {
  const first =
    firstLine(content)
      .split(/[。！？]/)[0]
      ?.trim() || "未命名记忆";
  const shown = Array.from(characters.segment(first), ({ segment }) => segment);
  return shown.length > 28 ? `${shown.slice(0, 28).join("")}…` : first;
}
