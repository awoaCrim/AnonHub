#!/usr/bin/env node
// Builds the desktop app (apps/desktop) for one system and processor: the host with its production dependencies, the
// desktop driver where agent-desktop ships one, and the Electron shell around them, as that system's installers
// (Windows: NSIS setup; macOS: dmg; Linux: AppImage and deb). Run after `yarn build`. `--platform` (win, mac, linux) and
// `--arch` (x64, arm64) default to this computer; `--version` names the release, else the app's own version is used.
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { downloadAgentDesktop, extractAgentDesktop } from "./agent-desktop.mjs";

const { values } = parseArgs({
  options: {
    output: { type: "string" },
    "agent-desktop": { type: "string" },
    version: { type: "string" },
    platform: { type: "string", default: { win32: "win", darwin: "mac" }[process.platform] ?? "linux" },
    arch: { type: "string", default: process.arch },
  },
});
if (values.version && !/^\d+\.\d+\.\d+$/.test(values.version)) throw new Error(`not a release version: ${values.version}`);
/** Each system: its Node name, its installers, and the agent-desktop files beside the host (none where it ships none). */
const PLATFORMS = {
  win: { os: "win32", targets: ["nsis"], driver: { x64: [["agent-desktop-win32-x64.exe"]] } },
  mac: {
    os: "darwin",
    targets: ["dmg"],
    driver: {
      x64: [["agent-desktop-darwin-x64"], ["agent-desktop-macos-helper-darwin-x64"]],
      arm64: [["agent-desktop-darwin-arm64"], ["agent-desktop-macos-helper-darwin-arm64"]],
    },
  },
  linux: {
    os: "linux",
    targets: ["AppImage", "deb"],
    driver: { x64: [["agent-desktop-linux-x64"], ["agent-desktop-linux-clipboard-owner-linux-x64", "agent-desktop-linux-clipboard-owner"]] },
  },
};
const platform = PLATFORMS[values.platform];
if (!platform) throw new Error(`unknown platform: ${values.platform}`);
if (values.arch !== "x64" && values.arch !== "arm64") throw new Error(`unknown arch: ${values.arch}`);
const output = resolve(values.output ?? ".release-local/desktop");
const runtime = join(output, "runtime");
await rm(output, { recursive: true, force: true });
await mkdir(runtime, { recursive: true });

// The workspaces as built, never state, chat data or credentials; then the host's production dependencies for the target.
const root = JSON.parse(await readFile("package.json", "utf8"));
await writeFile(join(runtime, "package.json"), JSON.stringify({ ...root, scripts: {}, devDependencies: {} }, null, 2));
for (const file of ["yarn.lock", "LICENSE", ".yarn/releases", ".yarn/patches"])
  await cp(file, join(runtime, file), { recursive: true }).catch((error) => {
    if (error.code !== "ENOENT" || file !== ".yarn/patches") throw error;
  });
await writeFile(
  join(runtime, ".yarnrc.yml"),
  [
    "nodeLinker: node-modules",
    "yarnPath: .yarn/releases/yarn-4.12.0.cjs",
    "enableScripts: false",
    "enableImmutableInstalls: false",
    "enableTelemetry: false",
    "supportedArchitectures:",
    `  os: [${platform.os}]`,
    `  cpu: [${values.arch}]`,
    ...(platform.os === "linux" ? ["  libc: [glibc]"] : []),
    "",
  ].join("\n"),
);
const workspaces = new Set();
for (const pattern of root.workspaces) {
  const directories = pattern.endsWith("/*")
    ? (await readdir(pattern.slice(0, -2), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => join(pattern.slice(0, -2), entry.name))
    : [pattern];
  for (const directory of directories) {
    if (directory === join("apps", "desktop") || !(await exists(join(directory, "package.json")))) continue;
    workspaces.add(directory.split(sep)[0]);
    await mkdir(join(runtime, directory), { recursive: true });
    for (const name of ["package.json", "dist", "lib"])
      await cp(join(directory, name), join(runtime, directory, name), { recursive: true }).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
  }
}
execFileSync(process.execPath, [".yarn/releases/yarn-4.12.0.cjs", "workspaces", "focus", "@yesimbot/server", "--production"], {
  cwd: runtime,
  stdio: "inherit",
});
for (const name of ["yarn.lock", ".yarn", ".yarnrc.yml"]) await rm(join(runtime, name), { recursive: true, force: true });

// Each workspace the host uses takes the place of its link in node_modules: on Windows the link is a junction to this
// build's absolute path, which an installed app does not have. The workspaces it does not use are left out.
const modules = join(runtime, "node_modules");
for (const entry of await readdir(modules, { withFileTypes: true })) {
  const links = entry.name.startsWith("@")
    ? (await readdir(join(modules, entry.name), { withFileTypes: true })).filter((it) => it.isSymbolicLink()).map((it) => join(modules, entry.name, it.name))
    : entry.isSymbolicLink()
      ? [join(modules, entry.name)]
      : [];
  for (const link of links) {
    const target = resolve(dirname(link), await readlink(link));
    await unlink(link);
    await rename(target, link);
  }
}
for (const directory of workspaces) await rm(join(runtime, directory), { recursive: true, force: true });
const left = (await readdir(runtime, { recursive: true, withFileTypes: true })).filter((it) => it.isSymbolicLink() && !it.parentPath.endsWith(".bin"));
if (left.length) throw new Error(`links left in the runtime: ${left.map((it) => join(it.parentPath, it.name)).join(", ")}`);

// onnxruntime-node (plugins/privacy's local model) ships every system's library, about 240 MB more than the target's
// own; v0.1.26's Windows installer carried them all (858 MB unpacked).
const onnxBinaries = join(modules, "onnxruntime-node/bin/napi-v6");
for (const system of await readdir(onnxBinaries).catch(() => []))
  for (const arch of await readdir(join(onnxBinaries, system)))
    if (system !== platform.os || arch !== values.arch) await rm(join(onnxBinaries, system, arch), { recursive: true });

// What goes into the app's resources beside the shell: the runtime archive and the files that must stay real.
const resources = join(output, "resources");
// The desktop driver beside the runtime, where agent-desktop has one for the target (not Linux or Windows on arm64): a
// program the system starts, so a real file outside the archive.
const driver = platform.driver[values.arch];
const drivers = join(resources, "agent-desktop");
if (driver) {
  await mkdir(drivers, { recursive: true });
  const work = await mkdtemp(join(tmpdir(), "anonhub-desktop-"));
  try {
    await extractAgentDesktop(values["agent-desktop"] ?? (await downloadAgentDesktop(work)), drivers, driver);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

// The runtime as one archive, which Electron reads as a folder: an installer writing some 14,000 small files took
// minutes on Windows. Native libraries stay real files beside it (runtime.asar.unpacked), as the system loads them.
const archive = join(resources, "runtime.asar");
const { createPackageWithOptions } = await import("@electron/asar");
await createPackageWithOptions(runtime, archive, { unpack: "*.{node,dll,dylib,so,so.*}" });
const unpacked = join(`${archive}.unpacked`, "node_modules");

// Every installed file, which the app checks at start: an update that left one out or cut the archive short says so
// instead of failing quietly. Only the archive's size is kept: signing on macOS changes the other files.
const installed = (await readdir(resources, { recursive: true, withFileTypes: true }))
  .filter((it) => it.isFile())
  .map((it) =>
    join(it.parentPath, it.name)
      .slice(resources.length + 1)
      .split(sep)
      .join("/"),
  )
  .sort();
await writeFile(join(resources, "install-files.json"), JSON.stringify({ files: installed, archiveSize: (await stat(archive)).size }));

// The shell, with the runtime as its resources.
execFileSync(process.execPath, ["build.mjs"], { cwd: "apps/desktop", stdio: "inherit" });
// Through the API: the command line takes `extraResources` as one string, and the runtime would be left out.
const builder = await import("electron-builder");
await builder.build({
  projectDir: resolve("apps/desktop"),
  targets: builder.Platform[{ win: "WINDOWS", mac: "MAC", linux: "LINUX" }[values.platform]].createTarget(platform.targets, builder.Arch[values.arch]),
  publish: "never",
  config: {
    extends: resolve("apps/desktop/electron-builder.yml"),
    directories: { output: join(output, "dist") },
    // electron-builder skips a node_modules at the root of what it copies: the unpacked libraries' one goes on its own.
    extraResources: [
      { from: archive, to: "runtime.asar" },
      { from: join(resources, "install-files.json"), to: "install-files.json" },
      ...((await exists(unpacked)) ? [{ from: unpacked, to: "runtime.asar.unpacked/node_modules" }] : []),
      ...(driver ? [{ from: drivers, to: "agent-desktop" }] : []),
    ],
    ...(values.version ? { extraMetadata: { version: values.version } } : {}),
  },
});
process.stdout.write(join(output, "dist") + "\n");

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}
