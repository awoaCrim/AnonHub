import { escapeMarkup } from "@yesimbot/contracts/parts";
import { formatForModel, type Clock } from "@yesimbot/foundation";

import { SHORT_ID_LENGTH } from "./store.js";
import type { MemoryNote } from "./types.js";

/** One note with its entries, each led by the ID that replaces or forgets it. */
export function renderNote(note: MemoryNote): string {
  const lines = note.entries.map((entry) => `- [${entry.id.slice(0, SHORT_ID_LENGTH)}] ${escapeMarkup(entry.text, true)}`);
  return [`## ${heading(note)}`, ...lines].join("\n");
}

/** One line per topic. */
export function renderDirectory(notes: readonly MemoryNote[], clock: Clock): string {
  return notes.map((note) => `- ${heading(note)}（${note.entries.length} 段，${formatForModel(note.updatedAt, clock)} 更新）`).join("\n");
}

/**
 * A conversation's memory for the start of its context: whole notes, the latest changed first, up to `maxChars`; every
 * note left out is still named in the directory, so the bot knows what it can open.
 */
export function renderMemory(notes: readonly MemoryNote[], maxChars: number, clock: Clock): string {
  if (!notes.length) return "";
  const shown: string[] = [];
  const rest: MemoryNote[] = [];
  let used = 0;
  for (const note of notes) {
    const text = renderNote(note);
    if (used + text.length > maxChars) {
      rest.push(note);
      continue;
    }
    used += text.length;
    shown.push(text);
  }
  return [
    '<long_term_memory readonly="true">',
    "你在本会话记下的长期记忆，一个主题一篇。",
    ...shown,
    ...(rest.length ? [`还有这些主题没放正文，用 recall 的 topic 打开：\n${renderDirectory(rest, clock)}`] : []),
    "</long_term_memory>",
  ].join("\n");
}

/** The name stands in brackets of its own: run together with the summary, the whole line came back as a new topic's name (production, 2026-12-23). */
function heading(note: MemoryNote): string {
  return `「${escapeMarkup(note.topic, true)}」${escapeMarkup(note.summary, true)}`;
}
