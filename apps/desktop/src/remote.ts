import { readFile } from "node:fs/promises";
// oxlint-disable-next-line no-restricted-imports -- 断开时把整个设备目录移到一旁，是移动不是写入（规范 03 的例外）
import { rename } from "node:fs/promises";
import { join } from "node:path";

import { DESKTOP_COMPATIBILITY } from "@yesimbot/contracts/platforms";
import type { DeviceStatus } from "@yesimbot/device-client";
import { systemClock } from "@yesimbot/foundation";
import { net, utilityProcess, type UtilityProcess, type WebContents } from "electron";

import type { DeviceReply, DeviceRequest, DeviceStatusMessage } from "./device.js";
import { deviceCapabilities, type LocalTools, writePrivate } from "./local.js";
import { appLog, keepOutput } from "./log.js";

const LINK_FILE = "remote.json";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * The app connected to a website (user, 2026-12-08): the window shows the website's console with its data, the local
 * bot is stopped (its data stays on disk for 断开网页), and this computer is one of the account's devices. The address
 * is typed by the person and kept for the next time; `connected` says whether the app is on it now.
 */
export interface RemoteLink {
  readonly version: 1;
  readonly origin: string;
  readonly connected: boolean;
  /**
   * The certificate the person chose to trust for this site although nothing vouches for it (self-signed), as
   * Electron's `sha256/<base64>` fingerprint: that one only, so another certificate in its place is refused again.
   */
  readonly certificate?: string;
}

/** The device process: each request is answered once. */
export class Device {
  private readonly child: UtilityProcess;
  private next = 0;
  private readonly waiting = new Map<number, { resolve: () => void; reject: (error: Error) => void }>();
  /** The connection to the website's gateway, as the device last reported it. */
  status: DeviceStatus = { state: "stopped" };
  private stopping = false;
  /** `onCrash`: the process ended without being stopped. */
  constructor(entry: string, client: string, root: string, onStatus: (status: DeviceStatus) => void, onCrash: () => void) {
    this.child = utilityProcess.fork(entry, ["--client", client, "--state", deviceState(root)], { serviceName: "AnonHub device", stdio: "pipe" });
    keepOutput(this.child, "device");
    this.child.on("message", (reply: DeviceReply | DeviceStatusMessage) => {
      if ("status" in reply) {
        this.status = reply.status;
        onStatus(reply.status);
        return;
      }
      const request = this.waiting.get(reply.id);
      this.waiting.delete(reply.id);
      if (reply.error) request?.reject(new Error(reply.error));
      else request?.resolve();
    });
    this.child.once("exit", (code) => {
      this.status = { state: "stopped", cause: `device_process_exited_${code}` };
      onStatus(this.status);
      for (const request of this.waiting.values()) request.reject(new Error("device_process_exited"));
      this.waiting.clear();
      if (!this.stopping) onCrash();
    });
  }
  request(request: DistributiveOmit<DeviceRequest, "id">): Promise<void> {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.child.postMessage({ ...request, id });
    });
  }
  async stop(): Promise<void> {
    this.stopping = true;
    await Promise.race([
      this.request({ type: "exit" }).catch((error: unknown) =>
        appLog(`device process did not take the exit request: ${error instanceof Error ? error.message : String(error)}`),
      ),
      new Promise((resolve) => setTimeout(resolve, 10_000)),
    ]);
    this.child.kill();
  }
}

export async function readRemote(root: string): Promise<RemoteLink | undefined> {
  try {
    return JSON.parse(await readFile(join(root, LINK_FILE), "utf8")) as RemoteLink;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export const writeRemote = (root: string, link: RemoteLink) => writePrivate(join(root, LINK_FILE), link);

/** A website's origin from what was typed: https, or http on this computer only; a bare host name means https. */
export function siteOrigin(input: string): string | undefined {
  const text = input.trim();
  if (!text) return;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.username || url.password || !(url.protocol === "https:" || (url.protocol === "http:" && loopback))) return;
    return url.origin;
  } catch {
    return;
  }
}

/**
 * Whether the website and this app can work together (`DESKTOP_COMPATIBILITY`): `client` when the app must update,
 * `site` when the website is the older one (a site from before the number reports none). An unreachable or foreign
 * site is no mismatch: the connection itself then fails or retries.
 */
export async function siteMismatch(origin: string): Promise<"client" | "site" | undefined> {
  let body: unknown;
  try {
    // Through the app's own network stack, which knows the certificate the person trusted for the site.
    const response = await net.fetch(`${origin}/yesimbot/admin/session`, { signal: AbortSignal.timeout(15_000) });
    const text = await response.text();
    if (!response.ok || text.length > 64 * 1024) return undefined;
    body = JSON.parse(text);
  } catch (error) {
    // Not a mismatch: the connection itself then fails visibly. The reason is kept in the log.
    appLog(`site compatibility not checked: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
  if (!body || typeof body !== "object" || !("authenticated" in body)) return undefined;
  const site = (body as { desktop?: unknown }).desktop;
  if (site === DESKTOP_COMPATIBILITY) return undefined;
  return typeof site === "number" && site > DESKTOP_COMPATIBILITY ? "client" : "site";
}

/** Whether the page, on the website, is signed in there. */
export async function signedIn(page: WebContents): Promise<boolean> {
  const result = await pageJson<{ authenticated?: unknown }>(page, "/yesimbot/admin/session").catch((error: unknown) => {
    appLog(`sign-in state of the site unreadable: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  });
  return result?.authenticated === true;
}

/** The account's device gateway and a one-time pairing code, asked by the page itself as the signed-in person. */
export async function sitePairing(page: WebContents): Promise<{ gateway: string; code: string }> {
  const manifest = await pageJson<{ gateway?: unknown }>(page, "/downloads/client.json");
  if (typeof manifest.gateway !== "string" || !manifest.gateway) throw new Error("device_gateway_unavailable");
  const pairing = await pageJson<{ code?: unknown }>(page, "/yesimbot/api/v1/devices/pair", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  if (typeof pairing.code !== "string") throw new Error("pairing_failed");
  return { gateway: manifest.gateway, code: pairing.code };
}

/** The device client's settings; rewritten on each start so the bot's browser port follows the app's. */
export function writeDeviceConfig(root: string, origin: string, gateway: string, tools: LocalTools, browserPort: number, workspace: string): Promise<void> {
  const secure = ["https:", "wss:"].includes(new URL(gateway).protocol);
  return writePrivate(join(deviceState(root), "config.json"), {
    version: 1,
    gateway,
    consoleUrl: origin,
    allowLoopback: !secure,
    workspaceRoot: workspace,
    capabilities: deviceCapabilities(tools, browserPort),
  });
}

/** The gateway the device was paired through, for later starts. */
export async function deviceGateway(root: string): Promise<string> {
  return (JSON.parse(await readFile(join(deviceState(root), "config.json"), "utf8")) as { gateway: string }).gateway;
}

/** This computer's device ID on the website, from the pairing's credential; absent before pairing. */
export async function pairedDevice(root: string): Promise<string | undefined> {
  try {
    return (JSON.parse(await readFile(join(deviceState(root), "credential.json"), "utf8")) as { deviceId: string }).deviceId;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The device's state is set aside whole (credential and ledgers, revoked or not), so a new pairing starts clean. */
export async function retireDevice(root: string): Promise<void> {
  try {
    await rename(deviceState(root), join(root, `remote-device-retired-${systemClock().now()}`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

const deviceState = (root: string) => join(root, "remote-device");

/** A same-origin request from the page, so the website's own cookie and origin check apply. */
async function pageJson<T>(page: WebContents, path: string, init: RequestInit = {}): Promise<T> {
  const result = (await page.executeJavaScript(
    `fetch(${JSON.stringify(path)}, ${JSON.stringify({ ...init, cache: "no-store" })}).then(async (r) => ({ ok: r.ok, status: r.status, body: await r.json().catch(() => null) }))`,
  )) as { ok: boolean; status: number; body: { message?: unknown } | null };
  if (!result.ok) throw new Error(typeof result.body?.message === "string" ? result.body.message : `site_${result.status}`);
  return result.body as T;
}
