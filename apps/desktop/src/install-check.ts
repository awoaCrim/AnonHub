import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/** How many files are looked at together. */
const BATCH = 256;

/**
 * The runtime's files that are missing, against the list the package was built with (`files.json`); empty when all
 * are there or the package has no list. An update interrupted half way leaves files out, and the bot or this computer
 * then fails without a clear reason.
 */
export async function missingFiles(runtime: string): Promise<string[]> {
  let files: string[];
  try {
    files = JSON.parse(await readFile(join(runtime, "files.json"), "utf8")) as string[];
  } catch {
    return [];
  }
  const missing: string[] = [];
  for (let at = 0; at < files.length; at += BATCH) {
    const batch = files.slice(at, at + BATCH);
    const found = await Promise.all(
      batch.map((file) =>
        stat(join(runtime, file)).then(
          () => true,
          () => false,
        ),
      ),
    );
    batch.forEach((file, index) => found[index] || missing.push(file));
  }
  return missing;
}
