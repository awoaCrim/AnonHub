import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { extensionFolder, placeExtension } from "../src/extension.js";

const directories: string[] = [];
afterEach(() => Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))));

it("keeps this version's extension in the folder the browser loads it from", async () => {
  const root = await mkdtemp(join(tmpdir(), "anonhub-extension-"));
  directories.push(root);
  const shipped = join(root, "shipped");
  await mkdir(shipped);
  for (const version of ["1", "2"]) {
    await writeFile(join(shipped, "manifest.json"), version);
    await writeFile(join(shipped, "background.js"), `run ${version}`);
    await placeExtension(root, shipped);
    expect(await readFile(join(extensionFolder(root), "manifest.json"), "utf8")).toBe(version);
    expect(await readFile(join(extensionFolder(root), "background.js"), "utf8")).toBe(`run ${version}`);
  }
});
