import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { errorFields, httpFetch, logger, systemClock } from "@yesimbot/foundation";
import WebSocket from "ws";
import { z } from "zod/v4";

import { remoteDebuggingAllowed } from "../browser-access.js";
import { localDesktopEndpoint } from "../config.js";

const linkLog = logger("yesimbot.device-browser");

export const targetId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** How long one CDP request may take. */
const REQUEST_MS = 5_000;

/** How long a call waits for the person to answer the browser's 「允许远程调试」 prompt; the prompt stays open after it. */
const APPROVAL_WAIT_MS = 30_000;

/** How long the person's browser may take to start and listen. */
const START_WAIT_MS = 15_000;

/** The largest message taken from the person's browser: a whole-tab screenshot of a large screen. */
const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/**
 * The browser the bot uses: `endpoint`, one started for it with a DevTools port, or the one the person uses every day
 * (`program`, with its user data directory `profile`), which lets programs in once the person ticked "Allow remote
 * debugging for this browser instance" on its inspect page.
 */
export type BrowserSource = { readonly endpoint: string } | { readonly program: string; readonly profile: string };

export interface BrowserTab {
  readonly id: string;
  readonly title: string;
  readonly url: string;
}

export interface CdpResults {
  "Page.enable": unknown;
  "Page.bringToFront": unknown;
  "Page.handleJavaScriptDialog": unknown;
  "Page.getFrameTree": { frameTree: { frame: { id: string; loaderId?: string } } };
  "Page.createIsolatedWorld": { executionContextId: number };
  "Page.navigate": { loaderId?: string; errorText?: string };
  "Runtime.evaluate": { result?: { value?: unknown; objectId?: string }; exceptionDetails?: unknown };
  "DOM.setFileInputFiles": unknown;
  "Page.setInterceptFileChooserDialog": unknown;
  "Page.captureScreenshot": { data?: string };
  "Input.dispatchKeyEvent": unknown;
  "Input.dispatchMouseEvent": unknown;
  "Input.insertText": unknown;
  "Input.setInterceptDrags": unknown;
  "Input.dispatchDragEvent": unknown;
}

export type CdpCall = <M extends keyof CdpResults>(method: M, params?: unknown) => Promise<CdpResults[M]>;

type CdpEvents = (method: string, params: Record<string, unknown>) => void;

/** One operation's hold on a tab. `opened()` refuses when it cannot connect; `close()` lets go; aborting the signal breaks it. */
export interface TabConnection {
  readonly call: CdpCall;
  opened(): Promise<void>;
  close(): void;
  terminate(): void;
}

/** How the driver reaches a browser. */
export interface BrowserLink {
  /** Whether the person works in this browser too: tabs are then used where they are, never brought to the front. */
  readonly shared: boolean;
  /** Rejects while the browser cannot be used. Never starts it or asks the person anything. */
  probe(signal: AbortSignal): Promise<void>;
  /** `passive`: only looks (the owner's screen view), so it neither starts the browser nor asks the person. */
  tabs(signal: AbortSignal, passive?: boolean): Promise<BrowserTab[]>;
  tab(id: string, signal: AbortSignal, onEvent?: CdpEvents): TabConnection;
  /** The new tab's ID; absent when the browser did not tell it. */
  open(url: string, signal: AbortSignal): Promise<string | undefined>;
  closeTab(id: string, signal: AbortSignal): Promise<void>;
  close(): void;
}

/** Refused before any page action was sent: nothing changed, so the bot may correct and retry. */
export class BrowserRefusal extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function refuse(signal: AbortSignal, code: string) {
  return (cause: unknown): never => {
    if (signal.aborted) throw cause;
    if (cause instanceof BrowserRefusal) throw cause;
    throw new BrowserRefusal(cause instanceof Error && cause.message === "browser_request_timeout" ? "browser_page_unresponsive" : code);
  };
}

export function browserLink(source: BrowserSource): BrowserLink {
  return "endpoint" in source ? new EndpointLink(source.endpoint) : new PersonalLink(source.program, source.profile);
}

/** A browser started for the bot: tabs over its DevTools HTTP endpoint, each operation on a connection of its own. */
class EndpointLink implements BrowserLink {
  readonly shared = false;
  private readonly targets = new Map<string, string>();
  constructor(private readonly endpoint: string) {
    const url = localDesktopEndpoint(endpoint);
    if (url.pathname !== "/") throw new Error("browser_endpoint_root_required");
  }
  async probe(signal: AbortSignal) {
    await this.tabs(signal);
  }
  async tabs(signal: AbortSignal): Promise<BrowserTab[]> {
    const response = await fetch(new URL("/json/list", this.endpoint), { signal, redirect: "error" });
    if (!response.ok || Number(response.headers.get("content-length")) > 1024 * 1024) throw new Error("browser_unavailable");
    const text = await response.text();
    if (text.length > 1024 * 1024) throw new Error("browser_response_too_large");
    const pages = z
      .array(z.object({ type: z.string(), id: targetId, title: z.string(), url: z.string(), webSocketDebuggerUrl: z.string().optional() }))
      .max(500)
      .parse(JSON.parse(text))
      .filter((page) => page.type === "page" && page.webSocketDebuggerUrl);
    this.targets.clear();
    for (const page of pages) this.targets.set(page.id, this.ownSocket(page.webSocketDebuggerUrl!));
    return pages.map(({ id, title, url }) => ({ id, title: title.slice(0, 1000), url: url.slice(0, 4096) }));
  }
  tab(id: string, signal: AbortSignal, onEvent?: CdpEvents): TabConnection {
    const url = this.targets.get(id);
    if (!url) throw new BrowserRefusal("browser_tab_not_found");
    return openTab(url, signal, onEvent);
  }
  async open(url: string, signal: AbortSignal) {
    const response = await fetch(new URL(`/json/new?${url}`, this.endpoint), { method: "PUT", signal, redirect: "error" }).catch(
      refuse(signal, "browser_unavailable"),
    );
    if (!response.ok) throw new BrowserRefusal("browser_tab_not_opened");
    const created = z.object({ id: targetId }).safeParse(await response.json().catch(() => undefined));
    return created.data?.id;
  }
  async closeTab(id: string, signal: AbortSignal) {
    const response = await fetch(new URL(`/json/close/${id}`, this.endpoint), { signal, redirect: "error" }).catch(refuse(signal, "browser_unavailable"));
    if (!response.ok) throw new BrowserRefusal("browser_tab_not_closed");
    await response.body?.cancel();
  }
  close() {}
  private ownSocket(address: string): string {
    const ws = new URL(address),
      base = new URL(this.endpoint);
    if (
      ws.protocol !== "ws:" ||
      ws.hostname !== base.hostname ||
      ws.port !== base.port ||
      ws.username ||
      ws.password ||
      ws.search ||
      ws.hash ||
      !ws.pathname.startsWith("/devtools/page/")
    )
      throw new Error("foreign_browser_endpoint");
    return ws.href;
  }
}

/** A connection to one tab's own socket. */
function openTab(url: string, signal: AbortSignal, onEvent?: CdpEvents): TabConnection {
  const socket = new WebSocket(url, { maxPayload: 8 * 1024 * 1024, handshakeTimeout: 5000 });
  let sequence = 0;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timeout: ReturnType<typeof setTimeout> }>();
  const fail = () => {
    for (const p of pending.values()) {
      clearTimeout(p.timeout);
      p.reject(new Error("browser_interrupted"));
    }
    pending.clear();
  };
  const abort = () => {
    fail();
    socket.terminate();
  };
  socket.on("error", fail);
  socket.on("close", fail);
  socket.on("message", (raw) => {
    try {
      const value = JSON.parse(raw.toString()) as { id?: number; error?: unknown; result?: unknown; method?: string; params?: Record<string, unknown> };
      if (value.method) onEvent?.(value.method, value.params ?? {});
      const p = pending.get(value.id ?? -1);
      if (!p) return;
      pending.delete(value.id!);
      clearTimeout(p.timeout);
      if (value.error) p.reject(new Error("browser_action_failed"));
      else p.resolve(value.result);
    } catch {
      abort();
    }
  });
  const call: CdpCall = <M extends keyof CdpResults>(method: M, params: unknown = {}): Promise<CdpResults[M]> =>
    new Promise((resolve, reject) => {
      if (signal.aborted || socket.readyState !== WebSocket.OPEN) {
        reject(new Error("browser_interrupted"));
        return;
      }
      const id = ++sequence;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error("browser_request_timeout"));
      }, REQUEST_MS);
      pending.set(id, { resolve: (value) => resolve(value as CdpResults[M]), reject, timeout });
      socket.send(JSON.stringify({ id, method, params }));
    });
  signal.addEventListener("abort", abort, { once: true });
  const opened = () =>
    new Promise<void>((resolve, reject) => {
      if (socket.readyState === WebSocket.OPEN) return resolve();
      socket.once("open", resolve);
      socket.once("error", reject);
      socket.once("close", () => reject(new Error("browser_interrupted")));
      if (signal.aborted) abort();
    }).catch(refuse(signal, "browser_unavailable"));
  const close = () => {
    signal.removeEventListener("abort", abort);
    for (const p of pending.values()) clearTimeout(p.timeout);
    socket.removeListener("close", fail);
    socket.close();
  };
  return { call, opened, close, terminate: () => socket.terminate() };
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timeout: ReturnType<typeof setTimeout>;
  readonly session?: string;
}

const messageSchema = z.object({
  id: z.number().optional(),
  method: z.string().optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown(),
  error: z.unknown(),
  sessionId: z.string().optional(),
});

/** Pages of the browser itself (settings, extensions, DevTools), which are the person's alone. */
const OWN_PAGES = /^(?:edge|chrome|brave|vivaldi|devtools|chrome-extension|chrome-untrusted):/i;

/**
 * The person's everyday browser. It shows a prompt for every new connection, so there is one for as long as both run,
 * and each operation attaches to its tab over it. The browser answers no DevTools HTTP request in this mode.
 */
class PersonalLink implements BrowserLink {
  readonly shared = true;
  private socket?: WebSocket;
  /** Settles when the person answered the prompt, or the browser closed. */
  private approval?: Promise<void>;
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly sessions = new Map<string, CdpEvents>();
  constructor(
    private readonly program: string,
    private readonly profile: string,
  ) {}

  async probe() {
    if (!(await remoteDebuggingAllowed(this.profile))) throw new BrowserRefusal("browser_debugging_off");
  }

  async tabs(signal: AbortSignal, passive = false): Promise<BrowserTab[]> {
    if (passive && this.socket?.readyState !== WebSocket.OPEN) throw new BrowserRefusal("browser_not_connected");
    await this.connected(signal);
    const { targetInfos } = z
      .object({ targetInfos: z.array(z.object({ targetId, type: z.string(), title: z.string(), url: z.string() })) })
      .parse(await this.request("Target.getTargets", {}, signal));
    return targetInfos
      .filter((target) => target.type === "page" && !OWN_PAGES.test(target.url))
      .map((target) => ({ id: target.targetId, title: target.title.slice(0, 1000), url: target.url.slice(0, 4096) }));
  }

  tab(id: string, signal: AbortSignal, onEvent?: CdpEvents): TabConnection {
    let session: string | undefined;
    let closed = false;
    const close = () => {
      closed = true;
      signal.removeEventListener("abort", close);
      if (!session) return;
      this.sessions.delete(session);
      this.fail((request) => request.session === session);
      const sessionId = session;
      session = undefined;
      // Gone already when the tab or the browser closed.
      if (this.socket?.readyState === WebSocket.OPEN) this.request("Target.detachFromTarget", { sessionId }).catch(() => {});
    };
    signal.addEventListener("abort", close, { once: true });
    const opened = async () => {
      const attached = z.object({ sessionId: z.string() }).parse(await this.request("Target.attachToTarget", { targetId: id, flatten: true }, signal));
      session = attached.sessionId;
      if (closed) return close();
      if (onEvent) this.sessions.set(session, onEvent);
      // A tab behind others otherwise counts as hidden and unfocused; the person's own tab stays in front.
      await this.request("Emulation.setFocusEmulationEnabled", { enabled: true }, signal, session);
    };
    const call: CdpCall = <M extends keyof CdpResults>(method: M, params: unknown = {}): Promise<CdpResults[M]> =>
      closed || !session
        ? Promise.reject(new Error("browser_interrupted"))
        : (this.request(method, params as Record<string, unknown>, signal, session) as Promise<CdpResults[M]>);
    return { call, opened: () => opened().catch(refuse(signal, "browser_unavailable")), close, terminate: close };
  }

  async open(url: string, signal: AbortSignal) {
    const tabs = await this.tabs(signal);
    const created = await this.request("Target.createTarget", { url, background: true, ...(tabs.length ? {} : { newWindow: true }) }, signal).catch(
      refuse(signal, "browser_tab_not_opened"),
    );
    return z.object({ targetId }).safeParse(created).data?.targetId;
  }

  async closeTab(id: string, signal: AbortSignal) {
    await this.connected(signal);
    await this.request("Target.closeTarget", { targetId: id }, signal).catch(refuse(signal, "browser_tab_not_closed"));
  }

  close() {
    this.socket?.terminate();
  }

  /** The connection, once the person let it in; starts their browser when it is not running. */
  private async connected(signal: AbortSignal): Promise<void> {
    if (this.socket?.readyState === WebSocket.OPEN) return;
    this.approval ??= this.connect(signal).finally(() => (this.approval = undefined));
    const approval = this.approval;
    // Answered after this call gave up waiting: the next one finds the connection, or asks again.
    approval.catch(() => {});
    const waited = new AbortController();
    try {
      await Promise.race([
        approval,
        delay(APPROVAL_WAIT_MS, undefined, { signal: AbortSignal.any([signal, waited.signal]) }).then(() => {
          throw new BrowserRefusal("browser_approval_pending");
        }),
      ]);
    } finally {
      waited.abort();
    }
  }

  private async connect(signal: AbortSignal): Promise<void> {
    if (!(await remoteDebuggingAllowed(this.profile))) throw new BrowserRefusal("browser_debugging_off");
    const address = (await this.address()) ?? (await this.start(signal));
    // No handshake timeout: it completes when the person answers.
    const socket = new WebSocket(address, { maxPayload: MAX_MESSAGE_BYTES });
    this.socket = socket;
    socket.on("message", (raw) => this.receive(String(raw)));
    socket.on("close", () => {
      if (this.socket === socket) this.socket = undefined;
      this.sessions.clear();
      this.fail(() => true);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.on("error", (error) => {
        linkLog.warn("device_browser.connection_failed", { ...errorFields(error) });
        reject(new BrowserRefusal("browser_approval_denied"));
      });
      socket.once("close", () => reject(new BrowserRefusal("browser_approval_denied")));
    });
  }

  /** Where the running browser listens. The file outlives the browser, so its port must answer too. */
  private async address(): Promise<string | undefined> {
    const file = await readFile(join(this.profile, "DevToolsActivePort"), "utf8").catch(() => "");
    const found = /^(\d{1,5})\r?\n(\/devtools\/browser\/[\w-]+)\s*$/.exec(file);
    if (!found) return undefined;
    try {
      const response = await httpFetch(`http://127.0.0.1:${found[1]}/json/version`, { purpose: "internal", timeoutMs: 2_000, maxBytes: 64 * 1024 });
      await response.cancel();
    } catch {
      return undefined;
    }
    return `ws://127.0.0.1:${found[1]}${found[2]}`;
  }

  /** The person's browser, as if they had opened it. */
  private async start(signal: AbortSignal): Promise<string> {
    const child = spawn(this.program, [], { cwd: dirname(this.program), detached: true, stdio: "ignore" });
    child.once("error", (error) => linkLog.warn("device_browser.start_failed", { ...errorFields(error) }));
    child.unref();
    const clock = systemClock();
    const deadline = clock.now() + START_WAIT_MS;
    while (clock.now() < deadline) {
      await delay(300, undefined, { signal });
      const address = await this.address();
      if (address) return address;
    }
    throw new BrowserRefusal("browser_not_started");
  }

  private request(method: string, params: Record<string, unknown>, signal?: AbortSignal, session?: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      if (signal?.aborted || socket?.readyState !== WebSocket.OPEN) return reject(new Error("browser_interrupted"));
      const id = ++this.sequence;
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("browser_request_timeout"));
      }, REQUEST_MS);
      this.pending.set(id, { resolve, reject, timeout, ...(session ? { session } : {}) });
      socket.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
    });
  }

  private receive(raw: string) {
    const message = messageSchema.safeParse(JSON.parse(raw)).data;
    if (!message) return;
    if (message.method && message.sessionId) this.sessions.get(message.sessionId)?.(message.method, message.params ?? {});
    const request = this.pending.get(message.id ?? -1);
    if (!request) return;
    this.pending.delete(message.id!);
    clearTimeout(request.timeout);
    if (message.error) request.reject(new Error("browser_action_failed"));
    else request.resolve(message.result);
  }

  private fail(which: (request: Pending) => boolean) {
    for (const [id, request] of this.pending) {
      if (!which(request)) continue;
      clearTimeout(request.timeout);
      this.pending.delete(id);
      request.reject(new Error("browser_interrupted"));
    }
  }
}
