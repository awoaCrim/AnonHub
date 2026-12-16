import { scryptSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { localPaths, prepareLocal, setPhone } from "../src/local.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

const read = async (file: string) => JSON.parse(await readFile(file, "utf8"));

async function signsIn(state: string, password: string): Promise<boolean> {
  const credential = await read(join(state, "data", "console-admin", "credential.json"));
  const hash = scryptSync(password, Buffer.from(credential.salt, "base64"), 64).toString("base64");
  return hash === credential.hash;
}

it("opens the bot to phones on the network with a password a person can type, and closes it again", async () => {
  const root = await mkdtemp(join(tmpdir(), "anonhub-local-"));
  directories.push(root);
  const paths = localPaths(root);
  let instance = await prepareLocal(paths, {});
  // An instance from before phones: its password was made for the window alone.
  instance = { ...instance, password: "f".repeat(64) };
  await writeFile(join(root, "desktop.json"), JSON.stringify(instance));
  const app = join(paths.state, "config", "app.json");
  const console = join(paths.state, "config", "yesimbot-console.json");
  expect((await read(app)).server).toEqual({ host: "127.0.0.1", port: instance.port });

  const on = await setPhone(paths, instance, true);
  expect(on.password).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
  expect(await signsIn(paths.state, on.password)).toBe(true);
  expect((await read(app)).server).toEqual({ host: "0.0.0.0", port: instance.port });
  // A phone writes from whichever address it opened, so no one origin is fixed.
  expect((await read(console)).config.admin.publicOrigin).toBe("");
  expect(await read(join(root, "desktop.json"))).toEqual(on);

  const off = await setPhone(paths, on, false);
  expect(off.password).toBe(on.password);
  expect((await read(app)).server).toEqual({ host: "127.0.0.1", port: instance.port });
  expect((await read(console)).config.admin.publicOrigin).toBe(`http://127.0.0.1:${instance.port}`);
});
