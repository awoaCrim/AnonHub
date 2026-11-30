import type { StickerCandidate, StickerProjection } from "./types.js";

/** Characters that carry no meaning for matching: punctuation and the most common particles. */
const NOISE = /[\s\p{P}\p{S}的了是在有和就都也很把被让]/gu;

/** How well one sticker's description and category answer a sentence; 0 means not at all. */
export function relevance(query: string, sticker: Pick<StickerProjection, "description" | "category">): number {
  const wanted = grams(query);
  return overlap(wanted, grams(sticker.description)) + overlap(wanted, grams(sticker.category));
}

/**
 * Relevance first; among similar hits the ones this conversation sent lately and the ones sent many times fall back.
 * Without a query every sticker is equally relevant, so only the rotation decides.
 */
export function rankStickers(stickers: readonly StickerProjection[], query: string | undefined, recent: ReadonlySet<string>): StickerCandidate[] {
  const ranked = stickers.flatMap((sticker) => {
    const base = query ? relevance(query, sticker) : 1;
    if (base <= 0) return [];
    const recentlyUsed = recent.has(sticker.id);
    const score = (base / (1 + 0.15 * Math.sqrt(sticker.usageCount))) * (recentlyUsed ? 0.4 : 1);
    return [{ sticker: { ...sticker, recentlyUsed }, score }];
  });
  ranked.sort(
    (left, right) =>
      right.score - left.score ||
      (left.sticker.lastUsedAt ?? "").localeCompare(right.sticker.lastUsedAt ?? "") ||
      right.sticker.createdAt.localeCompare(left.sticker.createdAt),
  );
  return ranked.map((item) => item.sticker);
}

function grams(text: string): { chars: Set<string>; pairs: Set<string> } {
  const chars = [...text.toLowerCase().replace(NOISE, "")];
  const pairs = new Set<string>();
  for (let index = 0; index + 1 < chars.length; index++) pairs.add(chars[index]! + chars[index + 1]!);
  return { chars: new Set(chars), pairs };
}

/** Character and bigram overlap with the query: Chinese has no spaces, so a word is a run of overlapping pairs. */
function overlap(query: ReturnType<typeof grams>, target: ReturnType<typeof grams>): number {
  let score = 0;
  for (const pair of query.pairs) if (target.pairs.has(pair)) score += 2;
  for (const char of query.chars) if (target.chars.has(char)) score += 0.5;
  return score;
}
