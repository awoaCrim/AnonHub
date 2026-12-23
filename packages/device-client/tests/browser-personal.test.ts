import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";

import { BROWSER_VIEW_READ, SCREEN_VIEW_PLATFORM, type DeviceInvocation } from "@yesimbot/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

import { LocalBrowserDriver, type BrowserPage } from "../src/drivers/browser.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const allow = (profile: string, on = true) =>
  writeFile(join(profile, "Local State"), JSON.stringify({ devtools: { remote_debugging: { "user-enabled": on } } }));

async function profileDirectory() {
  const profile = await mkdtemp(join(tmpdir(), "yesimbot-personal-"));
  cleanup.push(() => rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return profile;
}

function driverOf(profile: string, program = "/nowhere/browser") {
  const driver = new LocalBrowserDriver({ program, profile });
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

/** A browser as it is with "Allow remote debugging" ticked: no HTTP endpoint, and a prompt before each connection opens. */
async function personalBrowser() {
  const profile = await profileDirectory();
  await allow(profile);
  const state = {
    prompts: 0,
    answer: undefined as ((allowed: boolean) => void) | undefined,
    calls: [] as Array<{ method: string; params: unknown; sessionId?: string }>,
  };
  const sockets = new WebSocketServer({ noServer: true });
  const server: Server = createServer((_request, response) => response.writeHead(404).end());
  server.on("upgrade", (request, socket: Duplex, head) => {
    state.prompts++;
    state.answer = (allowed) => {
      if (!allowed) return void socket.destroy();
      sockets.handleUpgrade(request, socket, head, (client) =>
        client.on("message", (raw) => {
          const call = JSON.parse(String(raw)) as { id: number; method: string; params: unknown; sessionId?: string };
          state.calls.push(call);
          const result =
            call.method === "Target.getTargets"
              ? {
                  targetInfos: [
                    { targetId: "MINE", type: "page", title: "Mail", url: "https://mail.example/" },
                    { targetId: "SET", type: "page", title: "Settings", url: "edge://settings/" },
                    { targetId: "SW", type: "service_worker", title: "", url: "https://mail.example/sw.js" },
                  ],
                }
              : call.method === "Target.attachToTarget"
                ? { sessionId: `S${state.calls.length}` }
                : {};
          client.send(JSON.stringify({ id: call.id, result, ...(call.sessionId ? { sessionId: call.sessionId } : {}) }));
        }),
      );
    };
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    for (const client of sockets.clients) client.terminate();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await writeFile(join(profile, "DevToolsActivePort"), `${(server.address() as AddressInfo).port}\n/devtools/browser/abc-1`);
  return { profile, state, ...driverOf(profile) };
}

it("asks the person once, then works over that connection, on their pages only", async () => {
  const { execute, view, state } = await personalBrowser();
  // Watching neither starts anything nor asks.
  expect(await view()).toEqual({ status: "rejected", code: "browser_not_connected" });
  expect(state.prompts).toBe(0);

  const first = execute({ action: "tabs" });
  await vi.waitFor(() => expect(state.prompts).toBe(1));
  state.answer!(true);
  expect(await first).toMatchObject({ status: "succeeded", output: { tabs: [{ id: "MINE", title: "Mail", url: "https://mail.example/" }] } });
  await execute({ action: "tabs" });
  await execute({ action: "press", targetId: "MINE", key: "Enter" });
  expect(state.prompts).toBe(1);
  const methods = state.calls.map((call) => call.method);
  expect(methods).toContain("Emulation.setFocusEmulationEnabled");
  await vi.waitFor(() => expect(state.calls.map((call) => call.method)).toContain("Target.detachFromTarget"));
  expect(methods).not.toContain("Page.bringToFront");
});

it("says when the person refused, and asks again only when called again", async () => {
  const { execute, state } = await personalBrowser();
  const first = execute({ action: "tabs" });
  await vi.waitFor(() => expect(state.prompts).toBe(1));
  state.answer!(false);
  expect(await first).toEqual({ status: "rejected", code: "browser_approval_denied" });
  expect(state.prompts).toBe(1);
  const second = execute({ action: "tabs" });
  await vi.waitFor(() => expect(state.prompts).toBe(2));
  state.answer!(true);
  expect(await second).toMatchObject({ status: "succeeded" });
});

it("is unavailable until the person ticks it, and says so", async () => {
  const profile = await profileDirectory();
  const { driver, execute } = driverOf(profile);
  await expect(driver.probe(AbortSignal.timeout(1000))).rejects.toThrow("browser_debugging_off");
  expect(await execute({ action: "tabs" })).toEqual({ status: "rejected", code: "browser_debugging_off" });
  await allow(profile);
  await driver.probe(AbortSignal.timeout(1000));
  expect(driver.healthy()).toBe(true);
});

// Explicit opt-in: a disposable browser window with a new profile, never a person's browser.
it.skipIf(!process.env.YESIMBOT_TEST_BROWSER)(
  "works in a tab behind the person's own in a real browser",
  async () => {
    const profile = await profileDirectory();
    await mkdir(profile, { recursive: true });
    await allow(profile);
    const site = createServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(
        `<title>${request.url}</title><input placeholder="Name"><button onclick="document.title = document.querySelector('input').value + ' ' + document.visibilityState">Send</button>`,
      );
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise((resolve) => (site.closeAllConnections(), site.close(resolve))));
    const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    // The port switch lets connections in without the prompt, which only a person can answer.
    const browser = spawn(
      process.env.YESIMBOT_TEST_BROWSER!,
      ["--no-sandbox", "--no-first-run", "--remote-debugging-port=0", "--window-size=700,500", `--user-data-dir=${profile}`, `${origin}/mine`],
      { stdio: "ignore" },
    );
    cleanup.push(() => new Promise((resolve) => (browser.once("exit", resolve), browser.kill())));
    const { execute, view } = driverOf(profile);
    const done = async (input: unknown) => {
      const result = await execute(input);
      expect(result).toMatchObject({ status: "succeeded" });
      return (result as { output: { tabs: Array<{ title: string }>; targetId: string; page: BrowserPage; data: string } }).output;
    };
    await vi.waitFor(async () => expect((await done({ action: "tabs" })).tabs).toMatchObject([{ title: "/mine" }]), { timeout: 15_000, interval: 500 });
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
    const { tabs } = await done({ action: "close", targetId: opened.targetId });
    expect(tabs).toMatchObject([{ title: "/mine" }]);
  },
  60_000,
);
