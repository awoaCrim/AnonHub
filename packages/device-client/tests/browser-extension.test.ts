import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ConversationIdentity } from "@yesimbot/contracts";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";

import { LocalBrowserDriver } from "../src/drivers/browser.js";
import { ExtensionLink } from "../src/drivers/extension-link.js";

const PORT = 20429;
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

type Answer = (method: string, params: Record<string, unknown>) => unknown;

/** The extension's side: dials the client and answers what it asks. */
async function extension(answer: Answer, origin = "chrome-extension://abc") {
  const socket = new WebSocket(`ws://127.0.0.1:${PORT}/extension`, { origin });
  const asked: Array<{ method: string; params: Record<string, unknown> }> = [];
  socket.on("message", (raw) => {
    const { id, method, params } = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, unknown> };
    asked.push({ method, params });
    try {
      socket.send(JSON.stringify({ id, result: answer(method, params) ?? {} }));
    } catch (error) {
      socket.send(JSON.stringify({ id, error: String(error) }));
    }
  });
  await new Promise((resolve, reject) => (socket.once("open", resolve), socket.once("error", reject)));
  cleanup.push(() => socket.terminate());
  return { asked, socket, event: (tab: string, method: string, params = {}) => socket.send(JSON.stringify({ tab, method, params })) };
}

function link() {
  const created = new ExtensionLink(undefined, PORT);
  cleanup.push(() => created.close());
  return created;
}

const soon = () => AbortSignal.timeout(2_000);

it("lets in only an extension, never a web page", async () => {
  link();
  await expect(extension(() => ({}), "https://example.com")).rejects.toThrow();
  await expect(extension(() => ({}))).resolves.toBeDefined();
});

it("is unavailable until the extension connects, and lists pages an extension can work in", async () => {
  const browser = link();
  await expect(browser.probe(soon())).rejects.toThrow("browser_interrupted");
  await extension(() => [
    { id: "1", title: "Mail", url: "https://mail.example/" },
    { id: "2", title: "Settings", url: "edge://settings/" },
  ]);
  await vi.waitFor(() => browser.probe(soon()));
  expect(await browser.tabs(soon())).toEqual([{ id: "1", title: "Mail", url: "https://mail.example/" }]);
});

it("attaches to a tab once for the bot and the owner's view, and lets go after both", async () => {
  const browser = link();
  const { asked, event } = await extension(() => ({}));
  await vi.waitFor(() => expect(browser["socket"]).toBeDefined());
  const seen: string[] = [];
  const bot = browser.tab("1", soon(), (method) => seen.push(method));
  const view = browser.tab("1", soon());
  await Promise.all([bot.opened(), view.opened()]);
  event("1", "Page.javascriptDialogOpening");
  event("2", "Page.other");
  await vi.waitFor(() => expect(seen).toEqual(["Page.javascriptDialogOpening"]));
  bot.close();
  await view.call("Page.captureScreenshot");
  await expect(bot.call("Page.enable")).rejects.toThrow("browser_interrupted");
  expect(asked.filter(({ method }) => method === "attach")).toHaveLength(1);
  expect(asked.filter(({ method }) => method === "detach")).toHaveLength(0);
  view.close();
  await vi.waitFor(() => expect(asked.at(-1)).toEqual({ method: "detach", params: { tab: "1" } }));
});

it("fails what waits on a tab when the tab goes, and everything when the browser goes", async () => {
  const browser = link();
  const { event, socket } = await extension((method) => {
    if (method === "send") return new Promise(() => {});
    return {};
  });
  // Commands stay unanswered: only the events below end them.
  socket.removeAllListeners("message");
  socket.on("message", (raw) => {
    const { id, method } = JSON.parse(String(raw)) as { id: number; method: string };
    if (method !== "send") socket.send(JSON.stringify({ id, result: {} }));
  });
  await vi.waitFor(() => expect(browser["socket"]).toBeDefined());
  const one = browser.tab("1", soon());
  const two = browser.tab("2", soon());
  await Promise.all([one.opened(), two.opened()]);
  const first = one.call("Page.enable");
  const second = two.call("Page.enable");
  event("1", "detached");
  await expect(first).rejects.toThrow("browser_interrupted");
  socket.terminate();
  await expect(second).rejects.toThrow("browser_interrupted");
});

it("gives a page the contents of uploaded files, which an extension may not name on disk", async () => {
  const folder = await mkdtemp(join(tmpdir(), "extension-upload-"));
  cleanup.push(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "photo.png");
  await writeFile(path, "picture");
  const browser = link();
  const { asked } = await extension(() => ({}));
  await vi.waitFor(() => expect(browser["socket"]).toBeDefined());
  const tab = browser.tab("1", soon());
  await tab.opened();
  await tab.call("DOM.setFileInputFiles", { files: [path], objectId: "field" });
  const calls = asked
    .filter(({ method }) => method === "send")
    .map(({ params }) => params as { method: string; params: { arguments: Array<{ value: string }> } });
  expect(calls.every(({ method }) => method === "Runtime.callFunctionOn")).toBe(true);
  expect(calls.map(({ params }) => params.arguments.map(({ value }) => value))).toEqual([
    [Buffer.from("picture").toString("base64")],
    ["photo.png", "image/png"],
    [],
  ]);
});

it("works as the driver's browser", async () => {
  const driver = new LocalBrowserDriver({ extension: true });
  cleanup.push(() => driver.close());
  const conversation = { platform: "test", conversationId: "1", botId: "1", userId: "1", kind: "direct" } as unknown as ConversationIdentity;
  const invocation = { capability: "computer.browser", method: "execute", conversation, input: { action: "tabs" } } as never;
  expect(await driver.methods.execute!.execute(invocation, soon())).toEqual({ status: "rejected", code: "browser_unavailable" });
});
