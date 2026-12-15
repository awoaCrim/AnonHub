import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { missingFiles } from "../src/install-check.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

it("names the runtime files an interrupted update left out, and nothing for a package without a list", async () => {
  const runtime = await mkdtemp(join(tmpdir(), "anonhub-runtime-"));
  directories.push(runtime);
  expect(await missingFiles(runtime)).toEqual([]);
  await mkdir(join(runtime, "node_modules/zod"), { recursive: true });
  await writeFile(join(runtime, "node_modules/zod/index.js"), "");
  await writeFile(join(runtime, "files.json"), JSON.stringify(["node_modules/zod/index.js", "node_modules/@yesimbot/device-client/dist/index.js"]));
  expect(await missingFiles(runtime)).toEqual(["node_modules/@yesimbot/device-client/dist/index.js"]);
});
