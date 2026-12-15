import { mkdir, mkdtemp, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { INSTALL_LIST, missingFiles } from "../src/install-check.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

it("names the installed files an interrupted update left out or cut short, and the list when it is gone", async () => {
  const resources = await mkdtemp(join(tmpdir(), "anonhub-resources-"));
  directories.push(resources);
  expect(await missingFiles(resources, stat)).toEqual([INSTALL_LIST]);
  const library = "runtime.asar.unpacked/node_modules/onnxruntime-node/bin/onnxruntime_binding.node";
  await mkdir(join(resources, "runtime.asar.unpacked/node_modules/onnxruntime-node/bin"), { recursive: true });
  await writeFile(join(resources, "runtime.asar"), "archive");
  await writeFile(join(resources, library), "");
  await writeFile(
    join(resources, INSTALL_LIST),
    JSON.stringify({ files: ["runtime.asar", library, "agent-desktop/agent-desktop-win32-x64.exe"], archiveSize: 7 }),
  );
  expect(await missingFiles(resources, stat)).toEqual(["agent-desktop/agent-desktop-win32-x64.exe"]);
  await truncate(join(resources, "runtime.asar"), 3);
  expect(await missingFiles(resources, stat)).toEqual(["runtime.asar", "agent-desktop/agent-desktop-win32-x64.exe"]);
});
