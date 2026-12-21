import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../..", import.meta.url));

/**
 * Production, 2026-12-21: the host imported the packages' ES modules and the console their CommonJS builds, so each
 * package ran twice: the host's log level, log file and secret masking missed the other half, and an error Core threw
 * was no `AppError` to the console. A package has one build, an ES module, so the process loads it once.
 */
it("gives every workspace package one build, an ES module", async () => {
  const found: string[] = [];
  for (const group of ["apps", "packages", "plugins", "platforms", "providers"]) {
    for (const name of await readdir(join(root, group))) found.push(join(group, name));
  }
  found.push("core");
  const dual: string[] = [];
  for (const directory of found) {
    const manifest = await readFile(join(root, directory, "package.json"), "utf8").catch(() => undefined);
    if (!manifest) continue;
    const pkg = JSON.parse(manifest) as { name: string; type?: string; exports?: unknown; main?: string };
    // The desktop app is Electron's main process, bundled into one file; it is no package anything imports.
    if (pkg.name === "@yesimbot/desktop" || pkg.exports === undefined) continue;
    const entries = JSON.stringify(pkg.exports);
    if (pkg.type !== "module" || entries.includes('"require"') || entries.includes(".cjs") || pkg.main?.endsWith(".cjs")) dual.push(pkg.name);
  }
  expect(dual).toEqual([]);
});
