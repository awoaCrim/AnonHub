import { randomInt, scryptSync } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";

import { newId, newSecret, systemClock } from "@yesimbot/foundation";

/** This computer is the app's own: every tool, in private and group chats, for whoever the bot talks to. */
export const DEVICE_POLICY = { version: 1, direct: { enabled: true, tools: ["*"] }, group: { enabled: true, tools: ["*"] }, actors: [] } as const;

export const USERNAME = "admin";

const INSTANCE_FILE = "desktop.json";
const TYPED_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const TYPED_PASSWORD = /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/;
const PRIVATE_IPV4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** What the app keeps about its own instance, beside the host's state. */
export interface LocalInstance {
  readonly version: 1;
  readonly tenantId: string;
  readonly deviceId: string;
  /** The host's loopback port; the console's origin, so it changes only when another program has taken it. */
  readonly port: number;
  /** The bot's own browser's DevTools port, on loopback. */
  readonly browserPort: number;
  /** The console administrator's password; it signs the window in, and a phone types it (`phone`). */
  readonly password: string;
  /** Phones on the same network may open the bot: the host listens on every address, not only loopback. */
  readonly phone?: boolean;
  /** The bot's working directory on this computer, chosen in the tray; absent: `workspace` beside the instance. */
  readonly workspace?: string;
  /** The program of the bot's browser, chosen by the person; absent: one found on this computer. */
  readonly browser?: string;
}

export interface LocalPaths {
  /** Everything of this instance: the host's state, the device's ledger and workspace, the bot's browser profile. */
  readonly root: string;
  /** The host's state directory (`config/`, `data/`). */
  readonly state: string;
  readonly browserProfile: string;
}

/** The bundled agent-desktop, the desktop driver; absent where the app has none (development on another system). */
export interface LocalTools {
  readonly agentDesktop?: string;
}

export function localPaths(root: string): LocalPaths {
  return { root, state: join(root, "app"), browserProfile: join(root, "browser") };
}

/**
 * Sets up the instance on first start and keeps its ports usable on later ones. The host's settings are written once;
 * afterwards the console owns them, and only a port another program took is moved.
 */
export async function prepareLocal(paths: LocalPaths, tools: LocalTools): Promise<LocalInstance> {
  const existing = await readInstance(paths.root);
  if (!existing) return create(paths, tools);
  let instance = existing;
  if (!(await portFree(instance.port, listenHost(instance)))) {
    instance = { ...instance, port: await freePort() };
    await writeConsoleAccess(paths.state, instance);
  }
  if (!(await portFree(instance.browserPort, "127.0.0.1"))) {
    instance = { ...instance, browserPort: await freePort() };
    await moveBrowserPort(paths.state, instance.browserPort);
  }
  if (instance !== existing) await writePrivate(join(paths.root, INSTANCE_FILE), instance);
  return instance;
}

export const consoleOrigin = (instance: LocalInstance) => `http://127.0.0.1:${instance.port}`;

/**
 * Lets phones on the same network open the bot, or stops it; the caller restarts the host. A phone signs in with the
 * administrator's password, so one made for the window alone (64 hex digits) is replaced by one a person can type.
 */
export async function setPhone(paths: LocalPaths, instance: LocalInstance, on: boolean): Promise<LocalInstance> {
  let next: LocalInstance = { ...instance, phone: on };
  if (on && !TYPED_PASSWORD.test(instance.password)) {
    next = { ...next, password: typedPassword() };
    await writeCredential(paths.state, next.password);
  }
  await writeConsoleAccess(paths.state, next);
  await writePrivate(join(paths.root, INSTANCE_FILE), next);
  return next;
}

/** The addresses a phone on the same network can open: this computer's private IPv4 addresses, home networks first. */
export function phoneAddresses(instance: LocalInstance): string[] {
  const rank = (ip: string) => (ip.startsWith("192.168.") ? 0 : ip.startsWith("10.") ? 1 : 2);
  const ips = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal && PRIVATE_IPV4.test(entry.address))
    .map((entry) => entry.address);
  return [...new Set(ips)].sort((a, b) => rank(a) - rank(b)).map((ip) => `http://${ip}:${instance.port}`);
}

/** Where the bot's files and commands are on this computer, in either mode: what the person chose, or the default. */
export function workspaceDirectory(paths: LocalPaths, instance: LocalInstance): string {
  return instance.workspace ?? join(paths.root, "workspace");
}

/** Saves a newly chosen working directory and points the local bot's device at it; the caller restarts what uses it. */
export async function setWorkspace(paths: LocalPaths, instance: LocalInstance, directory: string): Promise<LocalInstance> {
  const next = { ...instance, workspace: directory };
  await writePrivate(join(paths.root, INSTANCE_FILE), next);
  await updateJson(join(paths.state, "local-device.json"), (device: Record<string, unknown>) => ({ ...device, workspaceRoot: directory }));
  return next;
}

/** Saves the browser the person chose, or forgets it (`undefined`) so one is found again; the caller restarts the browser. */
export async function setBrowser(paths: LocalPaths, instance: LocalInstance, browser: string | undefined): Promise<LocalInstance> {
  const { browser: _previous, ...rest } = instance;
  const next = browser ? { ...rest, browser } : rest;
  await writePrivate(join(paths.root, INSTANCE_FILE), next);
  return next;
}

/** What the bot may do on this computer, the same whether its data is here or on a website. */
export function deviceCapabilities(tools: LocalTools, browserPort: number) {
  return {
    files: true,
    shell: true,
    // A person's own computer: the driver never takes over the real mouse and keyboard, on Linux either.
    ...(tools.agentDesktop ? { agentDesktop: { command: tools.agentDesktop, physicalInput: false } } : {}),
    browser: { endpoint: `http://127.0.0.1:${browserPort}/` },
  };
}

export async function writePrivate(file: string, value: unknown): Promise<void> {
  await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}

async function create(paths: LocalPaths, tools: LocalTools): Promise<LocalInstance> {
  const instance: LocalInstance = {
    version: 1,
    tenantId: newId(),
    deviceId: newId(),
    port: await freePort(),
    browserPort: await freePort(),
    password: typedPassword(),
  };
  const app = paths.state;
  await writePrivate(join(app, "data", "yesimbot", "runtime-identity.json"), { version: 1, tenantId: instance.tenantId });
  await writeCredential(app, instance.password);
  await writePrivate(join(app, "local-device.json"), {
    version: 1,
    tenantId: instance.tenantId,
    deviceId: instance.deviceId,
    name: hostname() || "本机",
    createdAt: systemClock().now(),
    stateDirectory: join(paths.root, "device"),
    workspaceRoot: join(paths.root, "workspace"),
    policy: DEVICE_POLICY,
    capabilities: deviceCapabilities(tools, instance.browserPort),
  });
  const modules: Record<string, unknown> = {
    app: { server: { host: listenHost(instance), port: instance.port } },
    yesimbot: { enabled: true, config: { basePath: "data/yesimbot", allowedChannels: [] } },
    "yesimbot-console": {
      enabled: true,
      config: {
        admin: { enabled: true, publicOrigin: consoleOrigin(instance) },
        // The app's own console: QQ and WeChat only external, nothing of a website (user, 2026-12-08).
        webui: { enabled: true, local: true },
        accounts: { enabled: false },
        napcat: { enabled: false },
        wechat: { enabled: true },
      },
    },
    // No NapCat or agent-wechat of its own: an external QQ client dials in with this token, WeChat is an external daemon.
    "adapter-onebot": { enabled: true, config: { mode: "external", path: "/onebot", token: newSecret(32, { encoding: "hex" }) } },
    "adapter-wechat-bridge": { enabled: false, config: { mode: "external" } },
    "yesimbot-model-provider": { enabled: true, config: { connections: [] } },
    "yesimbot-device-connection": { enabled: true, config: { localConfigFile: "local-device.json" } },
    "yesimbot-workspace": { enabled: true, config: { computer: { deviceId: instance.deviceId } } },
  };
  for (const [name, value] of Object.entries(modules)) await writePrivate(join(app, "config", `${name}.json`), value);
  // Written last: an instance file means the instance is complete.
  await writePrivate(join(paths.root, INSTANCE_FILE), instance);
  return instance;
}

async function readInstance(root: string): Promise<LocalInstance | undefined> {
  try {
    return JSON.parse(await readFile(join(root, INSTANCE_FILE), "utf8")) as LocalInstance;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** The administrator's password, as the console checks it; the running host reads it at each sign-in. */
async function writeCredential(state: string, password: string): Promise<void> {
  const salt = Buffer.from(newSecret(16, { encoding: "hex" }), "hex");
  await writePrivate(join(state, "data", "console-admin", "credential.json"), {
    version: 1,
    username: USERNAME,
    salt: salt.toString("base64"),
    hash: scryptSync(password, salt, 64).toString("base64"),
  });
}

/**
 * Where the host listens and which page origin the console takes writes from: loopback and its own address alone, or,
 * for phones, every address, each request's own origin (no fixed one: a phone uses whichever address the network gave).
 */
async function writeConsoleAccess(state: string, instance: LocalInstance): Promise<void> {
  await updateJson(join(state, "config", "app.json"), (app: { server?: Record<string, unknown> }) => ({
    ...app,
    server: { ...app.server, host: listenHost(instance), port: instance.port },
  }));
  await updateJson(join(state, "config", "yesimbot-console.json"), (module: { config?: { admin?: Record<string, unknown> } }) => ({
    ...module,
    config: { ...module.config, admin: { ...module.config?.admin, publicOrigin: instance.phone ? "" : consoleOrigin(instance) } },
  }));
}

function listenHost(instance: LocalInstance): string {
  return instance.phone ? "0.0.0.0" : "127.0.0.1";
}

/** A password a person types on a phone: 12 letters and digits that do not look alike, in groups of four (about 59 bits). */
function typedPassword(): string {
  const group = () => Array.from({ length: 4 }, () => TYPED_ALPHABET[randomInt(TYPED_ALPHABET.length)]).join("");
  return `${group()}-${group()}-${group()}`;
}

async function moveBrowserPort(state: string, port: number): Promise<void> {
  await updateJson(join(state, "local-device.json"), (device: { capabilities?: Record<string, unknown> }) => ({
    ...device,
    capabilities: { ...device.capabilities, browser: { endpoint: `http://127.0.0.1:${port}/` } },
  }));
}

async function updateJson<T>(file: string, change: (value: T) => unknown): Promise<void> {
  await writePrivate(file, change(JSON.parse(await readFile(file, "utf8")) as T));
}

function portFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}
