#!/usr/bin/env node
// Merges the update files (latest.yml, latest-mac.yml, latest-linux*.yml) that electron-builder wrote for each processor
// of one system: each build lists only its own installer, and Windows and macOS name the file the same for x64 and
// arm64. The app picks its processor's installer from the merged list (electron-updater matches the arch in the name).
//   node scripts/merge-update-info.mjs <output> <dist>...
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { parse, stringify } from "yaml";

const [output, ...builds] = process.argv.slice(2);
if (!output || !builds.length) throw new Error("usage: merge-update-info.mjs <output> <dist>...");

const merged = new Map();
for (const build of builds)
  for (const name of (await readdir(build)).filter((it) => /^latest.*\.yml$/.test(it)).sort()) {
    const info = parse(await readFile(join(build, name), "utf8"));
    const earlier = merged.get(name);
    if (!earlier) {
      merged.set(name, info);
      continue;
    }
    if (earlier.version !== info.version) throw new Error(`${name}: versions differ (${earlier.version}, ${info.version})`);
    const urls = new Set(earlier.files.map((file) => file.url));
    earlier.files.push(...info.files.filter((file) => !urls.has(file.url)));
    if (info.releaseDate > earlier.releaseDate) earlier.releaseDate = info.releaseDate;
  }
if (!merged.size) throw new Error(`no update files in ${builds.join(", ")}`);
for (const [name, info] of merged) {
  // YAML 1.1 as the app reads it (js-yaml): the release date stays a quoted string, not a timestamp.
  await writeFile(join(output, name), stringify(info, { lineWidth: 0, version: "1.1" }));
  process.stdout.write(`${name}: ${info.files.map((file) => file.url).join(", ")}\n`);
}
