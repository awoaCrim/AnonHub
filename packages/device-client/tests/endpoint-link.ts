import WebSocket from "ws";
import { z } from "zod/v4";

import {
  BrowserRefusal,
  refuse,
  targetId,
  type BrowserLink,
  type BrowserTab,
  type CdpCall,
  type CdpEvents,
  type CdpResults,
  type TabConnection,
} from "../src/drivers/browser-link.js";

/** How long one CDP request may take. */
const REQUEST_MS = 5_000;

/**
 * A disposable test browser (or a fake one) over its DevTools HTTP endpoint, each operation on a connection of its own.
 * Only for tests: the client itself never uses a debugging port.
 */
export class EndpointLink implements BrowserLink {
  readonly shared = false;
  private readonly targets = new Map<string, string>();
  constructor(private readonly endpoint: string) {}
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
