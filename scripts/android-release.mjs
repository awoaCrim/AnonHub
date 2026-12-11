#!/usr/bin/env node
// The phone app's files for one GitHub release (.github/workflows/release.yml): the signed release APK as
// AnonHub-<version>.apk, and android.json, which the app's update check reads from the latest release
// (apps/android Updater.kt): its version, the APK's address on that release, its size and SHA-256.
//
//   node scripts/android-release.mjs --tag v0.1.25 --repo owner/name --out installers
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    apk: { type: "string", default: "apps/android/app/build/outputs/apk/release/app-release.apk" },
    tag: { type: "string" },
    repo: { type: "string" },
    out: { type: "string", default: "installers" },
  },
});
const tag = values.tag ?? "";
if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`--tag is vX.Y.Z, got ${tag}`);
if (!/^[\w.-]+\/[\w.-]+$/.test(values.repo ?? "")) throw new Error("--repo is owner/name");
const version = tag.slice(1);
const apkPath = resolve(values.apk);
const bytes = await readFile(apkPath);
const metadata = JSON.parse(await readFile(join(dirname(apkPath), "output-metadata.json"), "utf8"));
const build = metadata.elements?.[0];
if (metadata.variantName !== "release" || build?.versionName !== version || !Number.isSafeInteger(build?.versionCode))
  throw new Error(`not the release build of ${version}: ${JSON.stringify(build)}`);
// A v2+ signature lives in the APK Signing Block; an unsigned APK cannot update anyone.
if (!bytes.includes(Buffer.from("APK Sig Block 42"))) throw new Error("the APK is not signed");

const name = `AnonHub-${version}.apk`;
const sha256 = createHash("sha256").update(bytes).digest("hex");
const url = `https://github.com/${values.repo}/releases/download/${tag}/${name}`;
const manifest = { version: 1, versionCode: build.versionCode, versionName: version, url, size: bytes.length, sha256 };
const out = resolve(values.out);
await mkdir(out, { recursive: true });
await writeFile(join(out, name), bytes);
await writeFile(join(out, "android.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`${name} (${bytes.length} bytes, versionCode ${build.versionCode}) and android.json in ${out}`);
