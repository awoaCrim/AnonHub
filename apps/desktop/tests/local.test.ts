import { scryptSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { localPaths, prepareLocal, setPassword } from "../src/local.js";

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

it("opens the bot on the network like a website, signed in with the password the person sets", async () => {
  const root = await mkdtemp(join(tmpdir(), "anonhub-local-"));
  directories.push(root);
  const paths = localPaths(root);
  const app = join(paths.state, "config", "app.json");
  const console = join(paths.state, "config", "yesimbot-console.json");
  const instance = await prepareLocal(paths, {});
  expect((await read(app)).server).toEqual({ host: "0.0.0.0", port: instance.port });
  // A device writes from whichever address it opened, so no one origin is fixed.
  expect((await read(console)).config.admin.publicOrigin).toBe("");
  // Until the person sets one, nobody knows the password but the window.
  expect(instance.password).toMatch(/^[0-9a-f]{64}$/);
  expect(await signsIn(paths.state, instance.password)).toBe(true);

  const chosen = await setPassword(paths, instance, "我的 密码1");
  expect(await signsIn(paths.state, "我的 密码1")).toBe(true);
  expect(await read(join(root, "desktop.json"))).toEqual(chosen);

  // An instance made when the bot listened on loopback alone listens everywhere from its next start.
  await writeFile(app, JSON.stringify({ server: { host: "127.0.0.1", port: instance.port } }));
  expect(await prepareLocal(paths, {})).toEqual(chosen);
  expect((await read(app)).server).toEqual({ host: "0.0.0.0", port: instance.port });
});

it("lets the bot use the real mouse and keyboard, on computers set up before that too", async () => {
  const root = await mkdtemp(join(tmpdir(), "anonhub-local-"));
  directories.push(root);
  const paths = localPaths(root);
  const device = join(paths.state, "local-device.json");
  const tools = { agentDesktop: "/app/agent-desktop" };
  await prepareLocal(paths, tools);
  const made = await read(device);
  expect(made.capabilities.agentDesktop).toEqual({ command: "/app/agent-desktop" });

  // An instance of an older version refused real input; what else its settings hold stays.
  // An older version's own browser is gone; the person's browser takes its place once found.
  const capabilities = {
    ...made.capabilities,
    browser: { endpoint: "http://127.0.0.1:20422/" },
    projectRoots: ["/work"],
    agentDesktop: { command: "/old/agent-desktop", physicalInput: false },
  };
  await writeFile(device, JSON.stringify({ ...made, capabilities }));
  await prepareLocal(paths, tools);
  const next = await read(device);
  expect(next).toEqual({ ...made, capabilities: { ...next.capabilities, projectRoots: ["/work"] } });
  expect(next.capabilities.agentDesktop).toEqual({ command: "/app/agent-desktop" });
  expect(next.capabilities.browser).toBeUndefined();
  const browser = { extension: true, personal: { program: "/Applications/Edge", profile: "/Users/someone/Edge" } } as const;
  await prepareLocal(paths, { ...tools, browser });
  expect((await read(device)).capabilities.browser).toEqual(browser);
});
