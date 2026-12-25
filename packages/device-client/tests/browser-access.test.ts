import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, expect, it } from "vitest";

import { extensionInstalled } from "../src/browser-access.js";

let userData: string;
beforeEach(async () => void (userData = await mkdtemp(join(tmpdir(), "yesimbot-user-data-"))));
afterEach(() => rm(userData, { recursive: true, force: true }));

async function put(file: string, value: unknown) {
  await mkdir(dirname(join(userData, file)), { recursive: true });
  await writeFile(join(userData, file), JSON.stringify(value));
}
const settings = (...entries: object[]) => ({ extensions: { settings: Object.fromEntries(entries.map((entry, index) => [`id${index}`, entry])) } });

it("finds the extension loaded from a folder, in any profile and either file", async () => {
  await put("loaded/manifest.json", { name: "AnonHub" });
  await put("Default/Preferences", settings({ path: "/gone", disable_reasons: [] }, { disable_reasons: [8192] }));
  expect(await extensionInstalled(userData)).toBe(false);
  await put("Profile 2/Secure Preferences", settings({ path: join(userData, "loaded"), disable_reasons: [] }));
  expect(await extensionInstalled(userData)).toBe(true);
});

it("finds a packed one by the manifest the browser keeps, and not one switched off", async () => {
  const packed = { path: "abc/1.0.0_0", manifest: { name: "AnonHub" } };
  await put("Default/Preferences", settings({ ...packed, disable_reasons: [1] }, { path: "def/2.0_0", manifest: { name: "Other" } }));
  expect(await extensionInstalled(userData)).toBe(false);
  await put("Default/Preferences", settings(packed));
  expect(await extensionInstalled(userData)).toBe(true);
});

it("finds nothing where no browser has run", async () => {
  expect(await extensionInstalled(join(userData, "nowhere"))).toBe(false);
});
