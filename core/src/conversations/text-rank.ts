import { z } from "zod/v4";

/** Other wordings one search takes beside its query. */
const MAX_ALSO = 8;

/** The `also` field of every search over what was said. */
export const alsoInput = z
  .array(z.string().max(1024))
  .max(MAX_ALSO)
  .describe("同一件事的其他说法：同义词、简称和全称、中英文名、当时可能用的词。原话常和现在的叫法不同，一次给全")
  .optional();

/** Characters one excerpt shows. */
const EXCERPT_POINTS = 120;

/** Characters of an excerpt before what matched. */
const EXCERPT_LEAD = 40;

export interface TextRanker {
  /** 0: nothing of any wording is in the text. */
  score(text: string): number;
  /** The part of the text around what matched. */
  excerpt(text: string): string;
}

/**
 * Ranks texts by several wordings of one thing: what was said then is rarely what it is called now, so a text counts by
 * the wording it fits best: the weights of the terms it holds (BM25's IDF: a term most of the corpus holds says little),
 * twice when the whole wording is in it as written.
 */
export function textRanker(wordings: readonly string[], corpus: readonly string[]): TextRanker {
  const texts = corpus.map(fold);
  const weights = new Map<string, number>();
  const weight = (term: string) => {
    let value = weights.get(term);
    if (value === undefined) {
      const holding = texts.filter((text) => text.includes(term)).length;
      weights.set(term, (value = Math.log(1 + (texts.length - holding + 0.5) / (holding + 0.5))));
    }
    return value;
  };
  const wanted = wordings.map((wording) => {
    const phrase = fold(wording).replace(/\s+/g, " ").trim();
    const terms = recallTerms(wording);
    // A wording of other signs only (an emoji, one letter) is its own term.
    return { phrase, terms: [...new Set(terms.length ? terms : [phrase])].filter(Boolean).map((term) => ({ term, weight: weight(term) })) };
  });
  const marks = [
    ...wanted.map((item) => item.phrase),
    ...wanted
      .flatMap((item) => item.terms)
      .sort((left, right) => right.weight - left.weight)
      .map((item) => item.term),
  ].filter(Boolean);
  return {
    score: (text) => {
      const folded = fold(text);
      return Math.max(
        0,
        ...wanted.map(({ phrase, terms }) => {
          const matched = terms.reduce((sum, item) => sum + (folded.includes(item.term) ? item.weight : 0), 0);
          return folded.includes(phrase) ? matched * 2 : matched;
        }),
      );
    },
    excerpt: (text) => {
      const folded = fold(text);
      const at = unfoldedIndex(text, marks.map((mark) => folded.indexOf(mark)).find((index) => index >= 0) ?? 0);
      const points = Array.from(text);
      const center = Array.from(text.slice(0, at)).length;
      const from = Math.max(0, Math.min(center - EXCERPT_LEAD, points.length - EXCERPT_POINTS));
      const to = Math.min(points.length, from + EXCERPT_POINTS);
      return `${from > 0 ? "…" : ""}${points.slice(from, to).join("")}${to < points.length ? "…" : ""}`;
    },
  };
}

/** Bigram/word terms of a text, for lexical matching. */
function recallTerms(text: string): string[] {
  const terms: string[] = [];
  const folded = fold(text);
  for (const match of folded.matchAll(/[a-z0-9_]{2,}/g)) terms.push(match[0]);
  for (const match of folded.matchAll(/[\u3400-\u9fff]+/g)) {
    const run = match[0];
    if (run.length === 1) {
      terms.push(run);
      continue;
    }
    for (let index = 0; index < run.length - 1; index += 1) terms.push(run.slice(index, index + 2));
  }
  return terms;
}

/** Where in `text` its folded form's `index` comes from: folding makes some signs longer (℃ is °c) and joins others. */
function unfoldedIndex(text: string, index: number): number {
  let low = 0;
  let high = text.length;
  // The shortest beginning whose folded form reaches past the index ends with the sign it comes from.
  while (low < high) {
    const middle = (low + high) >> 1;
    if (fold(text.slice(0, middle + 1)).length > index) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** Case and full-width forms do not tell two texts apart. */
function fold(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}
