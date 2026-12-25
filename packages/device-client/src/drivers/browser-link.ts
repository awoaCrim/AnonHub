import { z } from "zod/v4";

export const targetId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/**
 * The browser the bot uses, always reached through this client's extension in it: one of its own, or with `personal`
 * the one the person uses every day (`program`, with its user data directory `profile`).
 */
export interface BrowserSource {
  readonly extension: true;
  readonly personal?: PersonalBrowser | undefined;
}

export interface PersonalBrowser {
  readonly program: string;
  readonly profile: string;
}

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
  "DOM.resolveNode": { object: { objectId?: string } };
  "Runtime.callFunctionOn": { exceptionDetails?: unknown };
  "Page.setInterceptFileChooserDialog": unknown;
  "Page.captureScreenshot": { data?: string };
  "Input.dispatchKeyEvent": unknown;
  "Input.dispatchMouseEvent": unknown;
  "Input.insertText": unknown;
  "Input.setInterceptDrags": unknown;
  "Input.dispatchDragEvent": unknown;
}

export type CdpCall = <M extends keyof CdpResults>(method: M, params?: unknown) => Promise<CdpResults[M]>;

export type CdpEvents = (method: string, params: Record<string, unknown>) => void;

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
  /** Rejects while the browser cannot be used. Never starts it. */
  probe(signal: AbortSignal): Promise<void>;
  /** `passive`: only looks (the owner's screen view), so it does not start the browser. */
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

/** Pages of the browser itself (settings, extensions, DevTools): the person's alone, and closed to extensions. */
export const OWN_PAGES = /^(?:edge|chrome|brave|vivaldi|devtools|chrome-extension|chrome-untrusted):/i;
