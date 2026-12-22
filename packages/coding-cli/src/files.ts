import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { parseTranscript } from "./jsonl.js";
import type { Json } from "./protocol.js";

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 512 * 1024;

/** The first and the last rows of a transcript; `tail` is empty when `head` is all of it. */
export interface Sample {
  size: number;
  head: Json[];
  tail: Json[];
}

export async function readRange(file: string, start: number, end: number): Promise<Buffer> {
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(Math.max(0, end - start));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** The ends of a transcript that may be huge; a line cut at either edge is left out. */
export async function sample(file: string): Promise<Sample> {
  const { size } = await stat(file);
  if (size <= HEAD_BYTES + TAIL_BYTES) return { size, head: parseTranscript(await readFile(file, "utf8")), tail: [] };
  const head = (await readRange(file, 0, HEAD_BYTES)).toString("utf8");
  const tail = (await readRange(file, size - TAIL_BYTES, size)).toString("utf8");
  return {
    size,
    head: parseTranscript(head.slice(0, head.lastIndexOf("\n"))),
    tail: parseTranscript(tail.slice(tail.indexOf("\n") + 1)),
  };
}

/** The newest rows of a sample. */
export function latest(rows: Sample): Json[] {
  return rows.tail.length ? rows.tail : rows.head;
}

/** The files under a directory whose name matches, down to `depth` levels below it; none when it is not there. */
export async function walk(directory: string, match: (name: string) => boolean, depth: number): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
    if (missing(error)) return [];
    throw error;
  });
  const found = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) return depth > 0 ? walk(path, match, depth - 1) : [];
      return match(entry.name) ? [path] : [];
    }),
  );
  return found.flat();
}

/** Files with the time they were last written, the newest first. */
export async function newestFirst(files: readonly string[]): Promise<{ file: string; at: number }[]> {
  const dated = await Promise.all(files.map(async (file) => ({ file, at: (await stat(file)).mtimeMs })));
  return dated.toSorted((a, b) => b.at - a.at);
}

/** Whether an error says the file is not there. */
export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}
