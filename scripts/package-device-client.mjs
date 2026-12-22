#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, copyFile, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { parseArgs } from "node:util";

import { build } from "esbuild";

import { AGENT_DESKTOP_NOTICE, downloadAgentDesktop, extractAgentDesktop } from "./agent-desktop.mjs";
import { packageWindowsNode } from "./package-windows-node.mjs";
const { values } = parseArgs({
  options: {
    output: { type: "string" },
    "windows-node": { type: "string" },
    "windows-arch": { type: "string" },
    "client-version": { type: "string" },
    "agent-desktop": { type: "string" },
  },
});
// A release version makes the client update itself from the site's signed manifest; without one it never does.
const clientVersion = values["client-version"];
if (clientVersion !== undefined && !/^[0-9]{1,6}(\.[0-9]{1,6}){1,3}$/.test(clientVersion)) throw new Error("invalid --client-version, e.g. 2026.1107.1930");
const output = resolve(values.output ?? ".release-local/device-client/dist");
await mkdir(output, { recursive: true });
const dependencyRoots = new Set();
for (const [entry, name] of [
  ["packages/device-client/src/cli.ts", "client.cjs"],
  ["packages/device-client/src/screenshot-worker.ts", "screenshot-worker.cjs"],
  ["packages/device-gateway/src/cli.ts", "gateway.cjs"],
  ["scripts/migrate-device-state.mjs", "migrate-state.cjs"],
]) {
  const result = await build({
    metafile: true,
    entryPoints: [entry],
    outfile: join(output, name),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    sourcemap: false,
    // ws optional native accelerators are unnecessary; the portable JavaScript implementation is used.
    external: ["bufferutil", "utf-8-validate"],
    banner: { js: "const __yesimbot_module_url = require('node:url').pathToFileURL(__filename).href;" },
    define: { "import.meta.url": "__yesimbot_module_url", ...(clientVersion ? { __YESIMBOT_CLIENT_VERSION__: JSON.stringify(clientVersion) } : {}) },
    logLevel: "warning",
  });
  for (const input of Object.keys(result.metafile.inputs)) {
    const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (match) dependencyRoots.add(match[1]);
  }
}
const notices = [];
for (const root of [...dependencyRoots].sort()) {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const licenseFiles = (await readdir(root)).filter((name) => /^(license|licence|copying|notice)(\.|$)/i.test(name));
  notices.push(`\n${manifest.name}@${manifest.version} (${manifest.license ?? "see package"})\n`);
  for (const file of licenseFiles) notices.push(await readFile(join(root, file), "utf8"));
}
await writeFile(join(output, "THIRD_PARTY_NOTICES.txt"), notices.join("\n"));
await copyFile("packages/device-client/windows/install.ps1", join(output, "install.ps1"));
await copyFile("packages/device-client/windows/Install.cmd", join(output, "Install.cmd"));
await copyFile("packages/device-client/README.md", join(output, "README.md"));
await copyFile("LICENSE", join(output, "LICENSE"));
if (values["windows-node"]) await packageWindowsNode(output, values["windows-node"], values["windows-arch"]);
if (values["agent-desktop"]) await packageAgentDesktop(output, values["agent-desktop"], values["windows-node"] ? "windows" : "portable");
else if (values["windows-node"]) {
  // A Windows client must actually contain its native desktop driver.
  const temporary = await mkdtemp(join(tmpdir(), "yesimbot-desktop-package-"));
  try {
    await packageAgentDesktop(output, await downloadAgentDesktop(temporary), "windows");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
const entries = [];
for (const file of (await readdir(output)).filter((name) => name !== "SHA256SUMS").sort()) {
  const bytes = await readFile(join(output, file));
  entries.push(`${createHash("sha256").update(bytes).digest("hex")}  ${file}`);
}
await writeFile(join(output, "SHA256SUMS"), entries.join("\n") + "\n");
process.stdout.write(output + "\n");

/**
 * agent-desktop, the desktop driver, ships beside client.cjs. The portable package takes macOS and Linux x64 (whose
 * clipboard helper must sit beside it under its plain name); the Windows package takes Windows x64.
 */
async function packageAgentDesktop(output, tarball, kind) {
  await extractAgentDesktop(
    tarball,
    output,
    kind === "windows"
      ? [["agent-desktop-win32-x64.exe"]]
      : [
          ["agent-desktop-darwin-arm64"],
          ["agent-desktop-macos-helper-darwin-arm64"],
          ["agent-desktop-darwin-x64"],
          ["agent-desktop-macos-helper-darwin-x64"],
          ["agent-desktop-linux-x64"],
          ["agent-desktop-linux-clipboard-owner-linux-x64", "agent-desktop-linux-clipboard-owner"],
        ],
  );
  notices.push(AGENT_DESKTOP_NOTICE);
  await writeFile(join(output, "THIRD_PARTY_NOTICES.txt"), notices.join("\n"));
}
