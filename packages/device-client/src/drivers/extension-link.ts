import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { errorFields, logger, systemClock } from "@yesimbot/foundation";
import { lookup } from "mime-types";
import WebSocket, { WebSocketServer } from "ws";
import { z } from "zod/v4";

import { extensionInstalled } from "../browser-access.js";
import {
  type BrowserLink,
  BrowserRefusal,
  type BrowserTab,
  type CdpCall,
  type CdpEvents,
  type CdpResults,
  OWN_PAGES,
  type PersonalBrowser,
  refuse,
  type TabConnection,
  targetId,
} from "./browser-link.js";
import { BrowserRequests } from "./browser-requests.js";

const linkLog = logger("yesimbot.device-browser");

/** Where the extension (`extension/background.js`) dials this client. */
const EXTENSION_PORT = 20422;

/** How long a running browser may take to dial in: its extension tries every second. */
const DIAL_WAIT_MS = 2_500;

/** How long the person's browser may take to start and dial in. */
const START_WAIT_MS = 15_000;

/** The largest message taken from the browser: a whole-tab screenshot of a large screen. */
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/** How much of a file goes to the page in one request. */
const FILE_CHUNK_BYTES = 2 * 1024 * 1024;

/** Run on a file field, in turn: a file's bytes piece by piece, the file they make, and at last all files into the field. */
const TAKE_CHUNK = `function (chunk) { (this.anonhubChunks ??= []).push(Uint8Array.from(atob(chunk), (c) => c.charCodeAt(0))); }`;
const TAKE_FILE = `function (name, type) { (this.anonhubFiles ??= []).push(new File(this.anonhubChunks ?? [], name, { type })); delete this.anonhubChunks; }`;
const TAKE_FILES = `function () {
  const files = new DataTransfer();
  for (const file of this.anonhubFiles) files.items.add(file);
  delete this.anonhubFiles;
  this.files = files.files;
  for (const type of ["input", "change"]) this.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
}`;

const tabSchema = z.object({ id: targetId, title: z.string(), url: z.string() });

const messageSchema = z.object({
  id: z.number().optional(),
  result: z.unknown(),
  error: z.unknown(),
  tab: z.string().optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
});

/** What holds a tab: the browser lets an extension attach to it once, for the bot's operation and the owner's view alike. */
interface Attachment {
  readonly attached: Promise<unknown>;
  readonly holders: Set<CdpEvents>;
}

/**
 * A browser reached through this client's extension in it: the extension dials this computer's loopback port and passes
 * DevTools commands on, so the browser runs without a debugging port and asks nobody. The person's own (`personal`) is
 * started when it is not running; the bot's own is kept running by its computer.
 */
export class ExtensionLink implements BrowserLink {
  readonly shared: boolean;
  private readonly server: WebSocketServer;
  private socket?: WebSocket;
  private readonly requests = new BrowserRequests();
  private readonly attachments = new Map<string, Attachment>();

  constructor(
    private readonly personal?: PersonalBrowser,
    port = EXTENSION_PORT,
  ) {
    this.shared = !!personal;
    this.server = new WebSocketServer({
      host: "127.0.0.1",
      port,
      path: "/extension",
      maxPayload: MAX_MESSAGE_BYTES,
      // Web pages reach loopback ports too, but cannot name an extension as their origin.
      verifyClient: ({ origin }: { origin?: string }) => !!origin?.startsWith("chrome-extension://"),
    });
    this.server.on("error", (error) => linkLog.warn("device_browser.listen_failed", { port, ...errorFields(error) }));
    this.server.on("connection", (socket) => this.accept(socket));
  }

  async probe(signal: AbortSignal) {
    if (this.connected || !this.personal) await this.tabs(signal);
    else await this.requireExtension(this.personal);
  }

  async tabs(signal: AbortSignal, passive = false): Promise<BrowserTab[]> {
    if (this.personal && !this.connected) {
      if (passive) throw new BrowserRefusal("browser_not_connected");
      await this.reach(this.personal, signal);
    }
    const tabs = z.array(tabSchema).parse(await this.request("tabs", {}, signal));
    return tabs.filter((tab) => !OWN_PAGES.test(tab.url)).map(({ id, title, url }) => ({ id, title: title.slice(0, 1000), url: url.slice(0, 4096) }));
  }

  tab(id: string, signal: AbortSignal, onEvent: CdpEvents = () => {}): TabConnection {
    // One per connection, so two that pass the same handler do not let go of each other's hold.
    const holder: CdpEvents = (method, params) => onEvent(method, params);
    let open = false;
    const close = () => {
      signal.removeEventListener("abort", close);
      open = false;
      this.letGo(id, holder);
    };
    signal.addEventListener("abort", close, { once: true });
    const call: CdpCall = <M extends keyof CdpResults>(method: M, params: unknown = {}): Promise<CdpResults[M]> =>
      !open || !this.attachments.get(id)?.holders.has(holder)
        ? Promise.reject(new Error("browser_interrupted"))
        : method === "DOM.setFileInputFiles"
          ? (giveFiles(call, params as { files: string[]; objectId?: string; backendNodeId?: number }) as Promise<CdpResults[M]>)
          : (this.request("send", { tab: id, method, params }, signal, id) as Promise<CdpResults[M]>);
    const opened = async () => {
      await this.hold(id, holder);
      signal.throwIfAborted();
      open = true;
    };
    return { call, opened: () => opened().catch(refuse(signal, "browser_unavailable")), close, terminate: close };
  }

  async open(url: string, signal: AbortSignal) {
    const created = await this.request("open", { url, background: this.shared }, signal).catch(refuse(signal, "browser_tab_not_opened"));
    return tabSchema.safeParse(created).data?.id;
  }

  async closeTab(id: string, signal: AbortSignal) {
    await this.request("close", { tab: id }, signal).catch(refuse(signal, "browser_tab_not_closed"));
  }

  close() {
    this.socket?.terminate();
    this.server.close();
  }

  private get connected() {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  /** The person's browser, started as if they had opened it when it does not dial in by itself. */
  private async reach(browser: PersonalBrowser, signal: AbortSignal): Promise<void> {
    await this.requireExtension(browser);
    if (await this.dialled(DIAL_WAIT_MS, signal)) return;
    const child = spawn(browser.program, [], { cwd: dirname(browser.program), detached: true, stdio: "ignore" });
    child.once("error", (error) => linkLog.warn("device_browser.start_failed", { ...errorFields(error) }));
    child.unref();
    if (!(await this.dialled(START_WAIT_MS, signal))) throw new BrowserRefusal("browser_not_started");
  }

  private async requireExtension(browser: PersonalBrowser): Promise<void> {
    if (!(await extensionInstalled(browser.profile))) throw new BrowserRefusal("browser_extension_missing");
  }

  private async dialled(ms: number, signal: AbortSignal): Promise<boolean> {
    const clock = systemClock();
    const deadline = clock.now() + ms;
    while (!this.connected && clock.now() < deadline) await delay(100, undefined, { signal });
    return this.connected;
  }

  private accept(socket: WebSocket) {
    socket.on("error", (error) => linkLog.warn("device_browser.connection_failed", { ...errorFields(error) }));
    // A second browser or profile with the extension: the one in use keeps its place, the other tries again later.
    if (this.connected) return socket.close();
    this.socket = socket;
    socket.on("message", (raw) => this.receive(String(raw)));
    socket.on("close", () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.attachments.clear();
      this.requests.interrupt();
    });
  }

  private receive(raw: string) {
    const message = messageSchema.safeParse(JSON.parse(raw)).data;
    if (!message) return;
    if (!message.tab || !message.method) return this.requests.settle(message);
    if (message.method !== "detached") {
      for (const holder of this.attachments.get(message.tab)?.holders ?? []) holder(message.method, message.params ?? {});
      return;
    }
    // The tab closed, or a person ended the session.
    this.attachments.delete(message.tab);
    this.requests.interrupt(message.tab);
  }

  private async hold(id: string, holder: CdpEvents) {
    let attachment = this.attachments.get(id);
    if (!attachment) {
      attachment = { attached: this.attach(id), holders: new Set() };
      this.attachments.set(id, attachment);
    }
    attachment.holders.add(holder);
    try {
      await attachment.attached;
    } catch (cause) {
      if (this.attachments.get(id) === attachment) this.attachments.delete(id);
      throw cause;
    }
  }

  private async attach(id: string) {
    await this.request("attach", { tab: id });
    if (!this.shared) return;
    const send = (method: string, params: Record<string, unknown>) => this.request("send", { tab: id, method, params }, undefined, id);
    // A tab behind others otherwise counts as hidden and unfocused; the person's own tab stays in front.
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    // Nor is such a tab drawn, and a screenshot waits for its next frame: casting it keeps it drawn until it is let go of.
    await send("Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 1, maxHeight: 1 });
  }

  private letGo(id: string, holder: CdpEvents) {
    const attachment = this.attachments.get(id);
    if (!attachment?.holders.delete(holder) || attachment.holders.size) return;
    this.attachments.delete(id);
    // Gone already when the tab or the browser closed.
    this.request("detach", { tab: id }).catch(() => {});
  }

  private request(method: string, params: Record<string, unknown>, signal?: AbortSignal, group?: string): Promise<unknown> {
    return this.requests.send(this.socket, { method, params }, signal, group);
  }
}

/** `DOM.setFileInputFiles` for an extension, which the browser lets name no file on disk: the page gets the contents instead. */
async function giveFiles(call: CdpCall, input: { files: string[]; objectId?: string; backendNodeId?: number }): Promise<unknown> {
  const objectId = input.objectId ?? (await call("DOM.resolveNode", { backendNodeId: input.backendNodeId })).object.objectId;
  const run = async (functionDeclaration: string, ...values: string[]) => {
    const { exceptionDetails } = await call("Runtime.callFunctionOn", { objectId, functionDeclaration, arguments: values.map((value) => ({ value })) });
    if (exceptionDetails) throw new Error("browser_action_failed");
  };
  for (const path of input.files) {
    const bytes = await readFile(path);
    for (let from = 0; from < bytes.length; from += FILE_CHUNK_BYTES) await run(TAKE_CHUNK, bytes.subarray(from, from + FILE_CHUNK_BYTES).toString("base64"));
    await run(TAKE_FILE, basename(path), lookup(path) || "");
  }
  await run(TAKE_FILES);
  return undefined;
}
