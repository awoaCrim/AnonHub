import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { BROWSER_VIEW_READ, SCREEN_VIEW_PLATFORM, type DeviceInvocation } from "@yesimbot/contracts";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";

import { extensionInstalled } from "../src/browser-access.js";
import { LocalBrowserDriver, type BrowserPage } from "../src/drivers/browser.js";
import { ExtensionLink } from "../src/drivers/extension-link.js";

const PORT = 20431;
const EXTENSION = fileURLToPath(new URL("../extension", import.meta.url));

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** A user data directory, and the extension's folder as the app keeps it; `install` writes down what the browser would. */
async function person() {
  const folder = await mkdtemp(join(tmpdir(), "yesimbot-personal-"));
  cleanup.push(() => rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const profile = join(folder, "profile");
  const extension = join(folder, "extension");
  await cp(EXTENSION, extension, { recursive: true });
  await mkdir(join(profile, "Default"), { recursive: true });
  const install = () =>
    writeFile(join(profile, "Default", "Preferences"), JSON.stringify({ extensions: { settings: { abc: { path: extension, disable_reasons: [] } } } }));
  return { folder, profile, extension, install };
}

function driverOf(profile: string, program = "/nowhere/browser") {
  const driver = new LocalBrowserDriver(new ExtensionLink({ program, profile }, PORT));
  cleanup.push(() => driver.close());
  const execute = (input: unknown, platform = "onebot") =>
    driver.methods.execute!.execute(
      {
        capability: "computer.browser",
        method: "execute",
        input,
        conversation: { platform, botId: "webui", conversationId: "screen" },
      } as unknown as DeviceInvocation,
      AbortSignal.timeout(20_000),
    );
  return { driver, execute, view: () => execute(structuredClone(BROWSER_VIEW_READ), SCREEN_VIEW_PLATFORM) };
}

/** The extension's side: dials the client and answers with one tab of the person's. */
async function dial(title = "Mail") {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const socket = new WebSocket(`ws://127.0.0.1:${PORT}/extension`, { origin: "chrome-extension://abc" });
  cleanup.push(() => socket.terminate());
  socket.on("message", (raw) => {
    const { id, method, params } = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, unknown> };
    calls.push({ method, params });
    const result = method === "tabs" ? [{ id: "1", title, url: "https://mail.example/" }] : method === "open" ? { id: "2", title: "", url: "" } : {};
    socket.send(JSON.stringify({ id, result }));
  });
  await new Promise((resolve, reject) => (socket.once("open", resolve), socket.once("error", reject)));
  return { calls, socket };
}

it("works behind the person's own tab", async () => {
  const { profile, install } = await person();
  await install();
  const { execute, view } = driverOf(profile);
  // Watching starts nothing.
  expect(await view()).toEqual({ status: "rejected", code: "browser_not_connected" });

  const { calls } = await dial();
  expect(await execute({ action: "tabs" })).toMatchObject({ status: "succeeded", output: { tabs: [{ id: "1", title: "Mail" }], note: expect.any(String) } });
  await execute({ action: "press", targetId: "1", key: "Enter" });
  await execute({ action: "open", url: "https://example.com/" });
  expect(calls).toContainEqual({ method: "send", params: { tab: "1", method: "Emulation.setFocusEmulationEnabled", params: { enabled: true } } });
  expect(calls).toContainEqual({ method: "send", params: { tab: "1", method: "Page.startScreencast", params: expect.any(Object) } });
  expect(calls).toContainEqual({ method: "open", params: { url: "https://example.com/", background: true } });
  expect(calls.map(({ params }) => params?.method)).not.toContain("Page.bringToFront");
});

it("is unavailable until the extension is installed, and says so", async () => {
  const { profile, install } = await person();
  const { driver, execute } = driverOf(profile);
  await expect(driver.probe(AbortSignal.timeout(1000))).rejects.toThrow("browser_extension_missing");
  expect(await execute({ action: "tabs" })).toEqual({ status: "rejected", code: "browser_extension_missing" });
  await install();
  await driver.probe(AbortSignal.timeout(1000));
  expect(driver.healthy()).toBe(true);
});

it("stays with the browser it has while another with the extension dials in", async () => {
  const { profile, install } = await person();
  await install();
  const { execute } = driverOf(profile);
  const first = await dial("First");
  const second = await dial("Second");
  await vi.waitFor(() => expect(second.socket.readyState).toBe(WebSocket.CLOSED));
  expect(await execute({ action: "tabs" })).toMatchObject({ output: { tabs: [{ title: "First" }] } });
  first.socket.terminate();
  await vi.waitFor(async () => {
    await dial("Second");
    expect(await execute({ action: "tabs" })).toMatchObject({ output: { tabs: [{ title: "Second" }] } });
  });
});

// Explicit opt-in: a disposable browser window with a new profile, never a person's browser.
it.skipIf(!process.env.YESIMBOT_TEST_BROWSER)(
  "works through the extension in a tab behind the person's own in a real browser, and takes an updated extension",
  async () => {
    const { profile, extension } = await person();
    const background = join(extension, "background.js");
    await writeFile(background, (await readFile(background, "utf8")).replace("20422", String(PORT)));
    const site = createServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(
        `<title>${request.url}</title><input placeholder="Name"><button onclick="document.title = document.querySelector('input').value + ' ' + document.visibilityState">Send</button>`,
      );
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise((resolve) => (site.closeAllConnections(), site.close(resolve))));
    const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

    // A person loads the extension on the browser's extensions page; here the browser is told to over a pipe, which lasts until it closes.
    const browser = spawn(
      process.env.YESIMBOT_TEST_BROWSER!,
      [
        ...["--no-sandbox", "--no-first-run", "--window-size=700,500", `--user-data-dir=${profile}`],
        ...["--remote-debugging-pipe", "--enable-unsafe-extension-debugging", `${origin}/mine`],
      ],
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
    );
    cleanup.push(() => new Promise((resolve) => (browser.once("exit", resolve), browser.kill())));
    const answered = new Promise<string>((resolve) => browser.stdio[4]!.once("data", (data) => resolve(String(data))));
    (browser.stdio[3] as Writable).write(`${JSON.stringify({ id: 1, method: "Extensions.loadUnpacked", params: { path: extension } })}\0`);
    expect(await answered).toContain('"result"');
    await vi.waitFor(async () => expect(await extensionInstalled(profile)).toBe(true), { timeout: 30_000, interval: 500 });

    const { driver, execute, view } = driverOf(profile);
    const done = async (input: unknown, using = execute) => {
      const result = await using(input);
      expect(result).toMatchObject({ status: "succeeded" });
      return (result as { output: { tabs: Array<{ title: string }>; targetId: string; page: BrowserPage; data: string } }).output;
    };
    expect((await done({ action: "tabs" })).tabs).toMatchObject([{ title: "/mine" }]);
    const opened = await done({ action: "open", url: `${origin}/bot` });
    const page = opened.page;
    expect(page.title).toBe("/bot");
    const ref = (name: string) => page.elements.find((element) => element.name === name)!.ref;
    const sent = await done({
      action: "sequence",
      targetId: opened.targetId,
      actions: [
        { action: "fill", ref: ref("Name"), text: "Anon" },
        { action: "click", ref: ref("Send") },
      ],
    });
    expect(sent.page.title).toBe("Anon visible");
    expect((await done({ action: "screenshot", targetId: opened.targetId })).data.length).toBeGreaterThan(1000);
    expect(await view()).toMatchObject({ status: "succeeded", output: { mediaType: "image/jpeg" } });
    expect((await done({ action: "close", targetId: opened.targetId })).tabs).toMatchObject([{ title: "/mine" }]);

    // The app updates: new files in the folder, and the client starts again.
    driver.close();
    await writeFile(background, (await readFile(background, "utf8")).replace('title: title ?? ""', 'title: "New " + title'));
    const manifest = join(extension, "manifest.json");
    await writeFile(manifest, JSON.stringify({ ...(JSON.parse(await readFile(manifest, "utf8")) as object), version: "99.0" }));
    const next = driverOf(profile);
    await vi.waitFor(async () => expect((await done({ action: "tabs" }, next.execute)).tabs).toMatchObject([{ title: "New /mine" }]), {
      timeout: 15_000,
      interval: 500,
    });
  },
  120_000,
);
