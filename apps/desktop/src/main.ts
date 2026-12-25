import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { hostname, userInfo } from "node:os";
import { join } from "node:path";

import { DESKTOP_DEVICE_HEADER, type DesktopClientState } from "@yesimbot/contracts/platforms";
import type { DeviceStatus } from "@yesimbot/device-client";
import { extensionInstalled } from "@yesimbot/device-client/browser-access";
import { httpFetch, systemClock } from "@yesimbot/foundation";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  type IpcMainInvokeEvent,
  Menu,
  type MenuItemConstructorOptions,
  nativeImage,
  nativeTheme,
  powerMonitor,
  session,
  shell,
  Tray,
  utilityProcess,
  type UtilityProcess,
} from "electron";
import { promises as originalFs } from "original-fs";

import { autostartEnabled, setAutostart } from "./autostart.js";
import { appExecutable, browserProfile, extensionsAddress, findBrowser, realSystem } from "./browser.js";
import {
  CANCEL_URL,
  CONNECT_URL,
  connectPage,
  DISCONNECT_URL,
  failurePage,
  mismatchPage,
  RETRY_URL,
  TRUST_URL,
  trustPage,
  UPDATE_URL,
} from "./connect-page.js";
import { extensionFolder, placeExtension } from "./extension.js";
import { missingFiles } from "./install-check.js";
import {
  consoleOrigin,
  type LocalInstance,
  localPaths,
  type LocalTools,
  networkAddresses,
  prepareLocal,
  readInstance,
  setBrowser,
  setPassword,
  setWorkspace,
  USERNAME,
  workspaceDirectory,
  writeCapabilities,
} from "./local.js";
import { appLog, keepOutput, logPath } from "./log.js";
import { notify } from "./notices.js";
import {
  Device,
  deviceGateway,
  pairedDevice,
  readRemote,
  retireDevice,
  signedIn,
  siteMismatch,
  siteOrigin,
  sitePairing,
  writeDeviceConfig,
  writeRemote,
} from "./remote.js";
import { loginShellPath, mergePath } from "./shell-path.js";
import { RELEASES, Updates } from "./updates.js";
import { rememberWindow, savedWindow } from "./window-state.js";

/** How long the host may take to answer after it starts. */
const READY_TIMEOUT_MS = 120_000;
/** How long the host may take to stop before the app exits anyway (the host's own limit is 30 s). */
const STOP_TIMEOUT_MS = 35_000;
const RESTART_MS = 3_000;
/** How often the browser is looked at while it has no extension: it writes one down some seconds after it is installed. */
const EXTENSION_POLL_MS = 3_000;
/** The window's sign-in is renewed well before the console's session (at most 168 hours) ends. */
const RENEW_MS = 6 * 3600_000;
const HIDDEN = "--hidden";

const ICON = join(__dirname, "..", "build", "icon.png");

/** Where the instance lives: the local application data on Windows (it can grow large), the app's own folder elsewhere. */
const root = process.platform === "win32" && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "AnonHub") : join(app.getPath("userData"), "local");

/** The host and its dependencies: the packaged archive (Electron reads it as a folder), or this repository's build while developing. */
const runtime = app.isPackaged ? join(process.resourcesPath, "runtime.asar") : join(app.getAppPath(), "..", "..");
/** The desktop driver for this system and processor, where agent-desktop ships one. */
const agentDesktop = join(
  app.isPackaged ? process.resourcesPath : runtime,
  "agent-desktop",
  `agent-desktop-${process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`,
);
const server = join(runtime, "node_modules", "@yesimbot", "server", "dist", "main.js");
const deviceClient = join(runtime, "node_modules", "@yesimbot", "device-client", "dist", "index.js");

/** Why the device's last attempt to reach the website's gateway failed, as the tray says it. */
const DEVICE_CAUSES: Record<string, string> = {
  ECONNREFUSED: "网关拒绝连接",
  ECONNRESET: "连接被中断",
  ETIMEDOUT: "连接超时",
  "Opening handshake has timed out": "连接超时",
  no_welcome: "网关没有回应",
  ENOTFOUND: "找不到网关地址",
  EAI_AGAIN: "找不到网关地址",
  ENETUNREACH: "网络不通",
  EHOSTUNREACH: "网络不通",
  http_401: "网关拒绝了这台电脑",
  http_403: "网关拒绝了这台电脑",
};

const MESSAGES: Record<string, string> = {
  owner_required: "只有账号所有者能添加电脑。",
  device_gateway_unavailable: "这个网站没有开放电脑连接。",
  revocation_not_confirmed: "网站没有确认撤销。",
  host_not_ready: "bot 两分钟内没有启动。",
  browser_not_supported: "bot 用不了这个程序，请选 Edge、Chrome 这类浏览器。",
};

let instance: LocalInstance;
let tools: LocalTools;
let mode: Mode = "local";
/** The website's origin while connecting or connected, else the last one typed. */
let site = "";
/** The certificate the person trusted for `site` although nothing vouches for it (`RemoteLink.certificate`). */
let trusted: string | undefined;
/** The untrusted certificate the site presented last, which 信任这个证书 trusts. */
let offered: string | undefined;
let host: UtilityProcess | undefined;
let device: Device | undefined;
/** This computer's device ID on the website while connected (`DESKTOP_DEVICE_HEADER`). */
let siteDevice: string | undefined;
let window: BrowserWindow | undefined;
let tray: Tray | undefined;
/** The person's browser the bot works in; `installed`: it has the AnonHub extension. */
let browser: { readonly program: string; readonly profile: string; readonly installed: boolean } | undefined;
let quitting = false;
let busy = false;
/** The website does not match this app (`siteMismatch`): its page is replaced by the mismatch page and the device stays off. */
let blocked: "client" | "site" | undefined;
const updates = new Updates(
  root,
  () => {
    refreshTray();
    showBlocked();
  },
  () => void restartToUpdate(),
);

/**
 * local: the bot runs here with this computer's data. connecting: the window is on a website until the person signs
 * in there. remote: the website's data in the window, the local bot stopped, this computer one of the account's devices.
 */
type Mode = "local" | "connecting" | "remote";

// Windows shows the app's notifications only under the ID its Start menu shortcut carries: `appId` in electron-builder.yml.
if (process.platform === "win32") app.setAppUserModelId("io.github.awoacrim.anonhub.desktop");
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => show());
  // macOS: clicking the Dock icon brings the hidden window back.
  app.on("activate", () => show());
  app.on("window-all-closed", () => undefined);
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    void quit();
  });
  app
    .whenReady()
    .then(start)
    .catch((error: unknown) => fail(error));
}

async function start(): Promise<void> {
  if (process.platform !== "darwin") Menu.setApplicationMenu(null);
  // Before the bot and the device start: they and every command they run take this PATH.
  if (process.platform !== "win32") process.env.PATH = mergePath(await loginShellPath(process.env.SHELL || userInfo().shell || "/bin/sh"), process.env.PATH);
  const paths = localPaths(root);
  await placeExtension(root);
  await lookForBrowser((await readInstance(root))?.browser);
  instance = await prepareLocal(paths, tools);
  const link = await readRemote(root);
  site = link?.origin ?? "";
  trusted = link?.certificate;
  trustSiteCertificate();
  nameThisComputer();
  if (link?.connected) mode = "remote";
  appLog(`start mode=${mode}${site ? ` site=${site}` : ""}`);
  createTray();
  answerPages();
  // After sleep the gateway connection is usually dead without either side knowing yet: dial again at once.
  powerMonitor.on(
    "resume",
    () =>
      void device
        ?.request({ type: "reconnect" })
        .catch((error: unknown) => appLog(`error reconnect after resume: ${error instanceof Error ? error.message : String(error)}`)),
  );
  setInterval(() => browser?.installed === false && void refreshBrowser(), EXTENSION_POLL_MS).unref();
  if (app.isPackaged) updates.start();
  if (app.isPackaged) void checkInstall();
  if (app.isPackaged && !existsSync(join(root, "autostart-set"))) await startWithSignIn(true);
  setInterval(
    () =>
      void (mode === "local" ? signIn() : recheck()).catch((error: unknown) =>
        appLog(`error renewing sign-in: ${error instanceof Error ? error.message : String(error)}`),
      ),
    RENEW_MS,
  ).unref();
  if (mode === "remote") {
    createWindow(!process.argv.includes(HIDDEN), site);
    blocked = await siteMismatch(site);
    if (blocked) showBlocked();
    else await startDevice().catch((error: unknown) => report("这台电脑没能连上网站", error));
    return;
  }
  startHost();
  await ready();
  await signIn();
  createWindow(!process.argv.includes(HIDDEN), consoleOrigin(instance));
}

/** Tells the page's site which of its account's computers this is, so the bot knows where the person writes from. */
function nameThisComputer(): void {
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const id = mode === "local" ? instance.deviceId : mode === "remote" ? siteDevice : undefined;
    if (!id || !details.url.startsWith(`${allowedOrigin()}/`)) return callback({ requestHeaders: details.requestHeaders });
    callback({ requestHeaders: { ...details.requestHeaders, [DESKTOP_DEVICE_HEADER]: id } });
  });
}

/** Files an update left out: said at once, with the installer that sets it right, instead of the bot failing quietly. */
async function checkInstall(): Promise<void> {
  const missing = await missingFiles(process.resourcesPath, originalFs.stat);
  if (!missing.length) return;
  appLog(`install incomplete: ${missing.length} files missing, e.g. ${missing[0]}`);
  const { response } = await dialog.showMessageBox({
    type: "error",
    message: "AnonHub 安装不完整",
    detail: `缺少 ${missing.length} 个文件，bot 或这台电脑的连接会用不了。重新安装 v${app.getVersion()} 可以修好，数据不受影响。`,
    buttons: ["下载安装包", "关闭"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) void shell.openExternal(`${RELEASES}/tag/v${app.getVersion()}`);
}

/** The address the window may show: the local console, or the website while connecting or connected. */
function allowedOrigin(): string {
  return mode === "local" ? consoleOrigin(instance) : site;
}

function startHost(): void {
  const child = utilityProcess.fork(join(__dirname, "host.cjs"), ["--main", server, "--state", localPaths(root).state], {
    serviceName: "AnonHub",
    cwd: localPaths(root).state,
    stdio: "pipe",
  });
  keepOutput(child, "host");
  host = child;
  child.once("exit", () => {
    // Stopped on purpose (quitting, or the app connected to a website): nothing to restart.
    if (host !== child) return;
    host = undefined;
    if (quitting) return;
    // The bot came down on its own: start it again and sign the window back in once it answers.
    setTimeout(() => {
      if (mode !== "local" || quitting) return;
      startHost();
      void ready()
        .then(signIn)
        .then(() => window?.loadURL(consoleOrigin(instance)));
    }, RESTART_MS);
  });
}

async function stopHost(): Promise<void> {
  const child = host;
  host = undefined;
  if (!child) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.postMessage({ type: "exit" });
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, STOP_TIMEOUT_MS))]);
  child.kill();
}

async function ready(): Promise<void> {
  const clock = systemClock();
  const deadline = clock.now() + READY_TIMEOUT_MS;
  let lastError: unknown;
  for (;;) {
    try {
      const response = await httpFetch(`${consoleOrigin(instance)}/yesimbot/admin/session`, { purpose: "internal", timeoutMs: 5_000, maxBytes: 64 * 1024 });
      await response.cancel();
      if (response.ok) return;
    } catch (error) {
      // Not listening yet; the last reason is kept for the failure below.
      lastError = error;
    }
    if (clock.now() > deadline) throw new Error("host_not_ready", { cause: lastError });
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/** Signs the window in as the console's administrator, whose password only the app holds. */
async function signIn(): Promise<void> {
  const origin = consoleOrigin(instance);
  const response = await httpFetch(`${origin}/yesimbot/admin/login`, {
    purpose: "internal",
    timeoutMs: 30_000,
    maxBytes: 64 * 1024,
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ username: USERNAME, password: instance.password }),
  });
  await response.cancel();
  if (!response.ok) throw new Error(`sign_in_failed_${response.status}`);
  for (const header of response.headers.getSetCookie()) {
    const [pair, ...attributes] = header.split(";").map((part) => part.trim());
    const at = pair!.indexOf("=");
    const maxAge = attributes.find((attribute) => /^max-age=/i.test(attribute));
    await session.defaultSession.cookies.set({
      url: origin,
      name: pair!.slice(0, at),
      value: pair!.slice(at + 1),
      path: "/",
      httpOnly: true,
      sameSite: "strict",
      ...(maxAge ? { expirationDate: systemClock().now() / 1000 + Number(maxAge.split("=")[1]) } : {}),
    });
  }
}

function createWindow(visible: boolean, url: string): void {
  const saved = savedWindow(root);
  window = new BrowserWindow({
    ...(saved?.bounds ?? { width: 1280, height: 840 }),
    minWidth: 360,
    minHeight: 480,
    show: false,
    title: "AnonHub",
    icon: ICON,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#000000" : "#ffffff",
    autoHideMenuBar: true,
    webPreferences: { sandbox: true, contextIsolation: true, spellcheck: false, preload: join(__dirname, "preload.cjs") },
  });
  if (saved?.maximized) window.maximize();
  rememberWindow(window, root);
  window.on("focus", () => {
    window?.flashFrame(false);
    void refreshBrowser();
  });
  const page = window.webContents;
  // A crashed page comes back by itself instead of leaving the window blank.
  page.on("render-process-gone", (_event, details) => {
    appLog(`page gone reason=${details.reason}`);
    if (details.reason !== "clean-exit" && !page.isDestroyed()) page.reload();
  });
  // The console's pages stay in the window; every other address opens in the person's browser.
  page.setWindowOpenHandler(({ url }) => {
    if (new URL(url).origin === allowedOrigin()) return { action: "allow" };
    void shell.openExternal(url);
    return { action: "deny" };
  });
  page.on("will-navigate", (event, url) => {
    if (url.startsWith("anonhub://")) {
      event.preventDefault();
      if (url.startsWith(CONNECT_URL)) void connect(new URL(url).searchParams.get("site") ?? "");
      else if (url.startsWith(CANCEL_URL)) {
        blocked = undefined;
        // The local bot kept running while connecting; the window goes back to it.
        if (mode === "connecting") {
          setMode("local");
          refreshTray();
        }
        void window?.loadURL(consoleOrigin(instance));
      } else if (url.startsWith(UPDATE_URL)) updateClient();
      else if (url.startsWith(RETRY_URL)) void (mode !== "remote" ? connect(site) : blocked ? recheck() : window?.loadURL(site));
      else if (url.startsWith(DISCONNECT_URL)) void disconnect();
      else if (url.startsWith(TRUST_URL)) void trustOffered();
      return;
    }
    if (new URL(url).origin === allowedOrigin()) return;
    event.preventDefault();
    void shell.openExternal(url);
  });
  const navigated = (url: string) => {
    if (!url.startsWith("http")) return;
    // The local console's sign-in page means its session ended (the host restarted, or it expired): sign in again.
    if (mode === "local" && new URL(url).pathname === "/login") void signIn().then(() => window?.loadURL(consoleOrigin(instance)));
    // On the website, once the person is signed in there, this computer joins the account.
    if (mode === "connecting" && new URL(url).origin === site)
      void signedIn(page).then((yes) => {
        if (yes) void finishConnect();
      });
  };
  // A website that does not load (a certificate this computer does not trust, no answer) says why instead of
  // leaving the window blank. An aborted load (-3) is only a newer navigation.
  page.on("did-fail-load", (_event, code, description, url, mainFrame) => {
    if (!mainFrame || code === -3 || mode === "local" || !url.startsWith("http") || new URL(url).origin !== site) return;
    const leave = mode === "remote" ? { label: "断开网页", url: DISCONNECT_URL } : { label: "取消", url: CANCEL_URL };
    const certificate = code <= -200 && code > -300;
    if (certificate && offered) return void window?.loadURL(trustPage(offered, !!trusted, leave));
    const reason = certificate ? "这个网站的证书无效，不能安全连接。" : `连不上这个网站（${description}）`;
    void window?.loadURL(failurePage(reason, leave));
  });
  page.on("did-navigate", (_event, url) => navigated(url));
  page.on("did-navigate-in-page", (_event, url) => navigated(url));
  window.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    window?.hide();
  });
  if (visible) window.once("ready-to-show", () => window?.show());
  void window.loadURL(url);
}

function show(): void {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/** 连接网页: the address page; the local bot keeps running until the website accepts this computer. */
function openConnect(): void {
  show();
  void window?.loadURL(connectPage(site));
}

async function connect(typed: string): Promise<void> {
  const origin = siteOrigin(typed);
  if (!origin) {
    void window?.loadURL(connectPage(typed, "只能连接 https 网站"));
    return;
  }
  if (origin !== site) {
    trusted = undefined;
    offered = undefined;
  }
  site = origin;
  blocked = await siteMismatch(origin);
  if (blocked) {
    showBlocked();
    return;
  }
  setMode("connecting");
  refreshTray();
  void window?.loadURL(origin);
}

/**
 * A certificate nothing vouches for (self-signed) is accepted for the website only when it is the one the person
 * trusted. The verifier serves the version check and loads after a restart; the window's certificate error serves
 * the moment of trusting, when Chromium still holds its earlier refusal.
 */
function trustSiteCertificate(): void {
  const ours = (hostname: string, fingerprint: string) => !!site && !!trusted && new URL(site).hostname === hostname && fingerprint === trusted;
  session.defaultSession.setCertificateVerifyProc((request, callback) =>
    callback(request.errorCode !== 0 && ours(request.hostname, request.certificate.fingerprint) ? 0 : -3),
  );
  app.on("certificate-error", (event, _contents, url, _error, certificate, callback) => {
    const parsed = new URL(url);
    if (!site || parsed.origin !== site) return callback(false);
    offered = certificate.fingerprint;
    if (!ours(parsed.hostname, certificate.fingerprint)) return callback(false);
    event.preventDefault();
    callback(true);
  });
}

/** 信任这个证书: the site's certificate is trusted from now on, and the site opened again. */
async function trustOffered(): Promise<void> {
  if (!offered || !site) return;
  trusted = offered;
  await writeRemote(root, { version: 1, origin: site, connected: mode === "remote", certificate: trusted }).catch((error: unknown) =>
    report("没能记住这个证书", error),
  );
  if (mode === "remote") void window?.loadURL(site);
  else void connect(site);
}

/** Connected: a website that no longer matches (it was updated) stops this computer's device until both match again. */
async function recheck(): Promise<void> {
  if (mode !== "remote" || busy) return;
  const mismatch = await siteMismatch(site);
  if (mismatch === blocked) return showBlocked();
  blocked = mismatch;
  if (blocked) {
    await device?.stop();
    device = undefined;
    showBlocked();
    return;
  }
  void window?.loadURL(site);
  await startDevice().catch((error: unknown) => report("这台电脑没能连上网站", error));
}

function showBlocked(): void {
  if (!blocked) return;
  const leave = mode === "remote" ? { label: "断开网页", url: DISCONNECT_URL } : { label: "取消", url: CANCEL_URL };
  void window?.loadURL(mismatchPage(blocked, leave, updateAction()));
}

/** The update step on the mismatch page, as the tray shows it. */
function updateAction(): { label: string; url?: string } {
  const state = updates.state;
  if (state.step === "checking") return { label: "正在检查更新…" };
  if (state.step === "downloading") return { label: `正在下载 v${state.version}…` };
  if (state.step === "ready") return { label: `重启以更新到 v${state.version}`, url: UPDATE_URL };
  if (state.step === "available") return { label: `下载 v${state.version}`, url: UPDATE_URL };
  return { label: "检查更新", url: UPDATE_URL };
}

function updateClient(): void {
  const state = updates.state;
  if (state.step === "ready") void restartToUpdate();
  else if (state.step === "available") updates.openRelease();
  else void updates.checkNow();
}

/** Signed in on the website: pair this computer to the account, then leave the local data for the website's. */
async function finishConnect(): Promise<void> {
  if (busy || mode !== "connecting" || !window) return;
  busy = true;
  const page = window.webContents;
  try {
    const { gateway, code } = await sitePairing(page);
    await writeDeviceConfig(root, site, gateway, tools, workspaceDirectory(localPaths(root), instance));
    device = openDevice();
    await device.request({ type: "pair", code, name: hostname() || "AnonHub" });
    siteDevice = await pairedDevice(root);
    await device.request({ type: "start" });
    await writeRemote(root, { version: 1, origin: site, connected: true, ...(trusted ? { certificate: trusted } : {}) });
    setMode("remote");
    refreshTray();
    await stopHost();
  } catch (error) {
    await device
      ?.request({ type: "unpair" })
      .catch((unpairError: unknown) => appLog(`error unpair: ${unpairError instanceof Error ? unpairError.message : String(unpairError)}`));
    await device?.stop();
    device = undefined;
    siteDevice = undefined;
    await retireDevice(root);
    setMode("local");
    refreshTray();
    void window.loadURL(consoleOrigin(instance));
    report("这台电脑没能加入网站上的账号", error);
  } finally {
    busy = false;
  }
}

/** A later start of the app on a connected website: the device comes back with its pairing. */
async function startDevice(): Promise<void> {
  await writeDeviceConfig(root, site, await deviceGateway(root), tools, workspaceDirectory(localPaths(root), instance));
  siteDevice = await pairedDevice(root);
  device = openDevice();
  await device.request({ type: "start" });
}

/** The device process; one that ends on its own is started again, so this computer does not stay offline. */
function openDevice(): Device {
  const opened: Device = new Device(join(__dirname, "device.cjs"), deviceClient, root, deviceChanged, () => {
    if (device !== opened || mode !== "remote" || quitting) return;
    appLog("device process ended, starting it again");
    device = undefined;
    setTimeout(() => {
      if (device || mode !== "remote" || quitting || blocked) return;
      void startDevice().catch((error: unknown) => appLog(`error device restart: ${error instanceof Error ? error.message : String(error)}`));
    }, RESTART_MS);
  });
  return opened;
}

/** 断开网页: the website forgets this computer, and the window goes back to the local bot and its data. */
async function disconnect(): Promise<void> {
  if (busy) return;
  blocked = undefined;
  if (mode === "connecting") {
    // Not joined yet: the local bot never stopped.
    setMode("local");
    refreshTray();
    void window?.loadURL(consoleOrigin(instance));
    return;
  }
  busy = true;
  try {
    if (device) {
      const revoked = await device.request({ type: "unpair" }).then(
        () => true,
        () => false,
      );
      if (!revoked) {
        const { response } = await dialog.showMessageBox({
          type: "warning",
          message: "网站上的这台设备没能撤销",
          detail: "断开后，网站上会留下一台离线的设备，可以在网页的电脑设置里删除。",
          buttons: ["断开", "取消"],
          defaultId: 1,
          cancelId: 1,
        });
        if (response === 1) return;
      }
      await device.stop();
      device = undefined;
    }
    siteDevice = undefined;
    await retireDevice(root);
    await writeRemote(root, { version: 1, origin: site, connected: false, ...(trusted ? { certificate: trusted } : {}) });
    setMode("local");
    refreshTray();
    show();
    startHost();
    await ready();
    await signIn();
    await window?.loadURL(consoleOrigin(instance));
  } catch (error) {
    report("没能回到本地", error);
  } finally {
    busy = false;
  }
}

/** local, connecting, remote: each change goes to app.log. */
function setMode(next: Mode): void {
  if (mode !== next) appLog(`mode ${mode} -> ${next}${next === "local" ? "" : ` site=${site}`}`);
  mode = next;
}

/** The device's connection changed: app.log has it (device.log has the raw line), the tray shows it. */
function deviceChanged(status: DeviceStatus): void {
  appLog(`device ${status.state}${status.route ? ` route=${status.route}` : ""}${status.cause ? ` cause=${status.cause}` : ""}`);
  refreshTray();
}

/** The bot has no browser it may use: said first in the tray, as the settings page says it. */
function browserItem(): MenuItemConstructorOptions[] {
  if (!browser) return [{ label: "没有找到 bot 能用的浏览器", enabled: false }];
  return browser.installed ? [] : [{ label: "浏览器还没装 AnonHub 扩展", click: installExtension }];
}

/** Finds the person's browser (`chosen`, else one on this computer) and what the bot is told of it. */
async function lookForBrowser(chosen: string | undefined): Promise<void> {
  const program = chosen && realSystem.exists(chosen) ? chosen : await findBrowser();
  const profile = program && browserProfile(program);
  browser = program && profile ? { program, profile, installed: await hasExtension(profile) } : undefined;
  tools = {
    agentDesktop: existsSync(agentDesktop) ? agentDesktop : undefined,
    ...(browser ? { browser: { extension: true, personal: { program: browser.program, profile: browser.profile } } } : {}),
  };
}

/** The person installs or removes it in the browser and comes back to this window: read again then. */
async function refreshBrowser(): Promise<void> {
  const current = browser;
  if (!current) return;
  const installed = await hasExtension(current.profile);
  if (browser !== current || installed === current.installed) return;
  browser = { ...current, installed };
  refreshTray();
}

/** What only the person can do in their browser is laid out for them: the folder to drag in, and the page's address to paste. */
function installExtension(): void {
  if (!browser) return;
  clipboard.writeText(extensionsAddress(browser.program));
  shell.showItemInFolder(extensionFolder(root));
}

function hasExtension(profile: string): Promise<boolean> {
  return extensionInstalled(profile).catch((error: unknown) => {
    appLog(`error browser state: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  });
}

/** While connected to a website and the device is not online there: why, as the tray's first line. */
function deviceItem(): MenuItemConstructorOptions[] {
  const status = device?.status;
  if (mode !== "remote" || !status || status.state === "online") return [];
  const label =
    status.state === "revoked"
      ? "这台电脑已在网站上移除"
      : status.cause
        ? `电脑没连上网站：${DEVICE_CAUSES[status.cause] ?? (/CERT|certificate/i.test(status.cause) ? "证书不受信任" : status.cause)}`
        : "正在连接网站…";
  return [{ label, enabled: false }];
}

function report(title: string, error: unknown): void {
  const code = error instanceof Error ? error.message : String(error);
  const cause =
    error instanceof Error && error.cause !== undefined ? ` (cause: ${error.cause instanceof Error ? error.cause.message : String(error.cause)})` : "";
  appLog(`error ${title}: ${code}${cause}`);
  dialog.showErrorBox(title, MESSAGES[code] ?? code);
}

function createTray(): void {
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.setToolTip("AnonHub");
  tray.on("click", () => show());
  refreshTray();
}

/** The app's settings as the page sees them. */
function clientState(): DesktopClientState {
  const state = updates.state;
  return {
    autostart: autostartEnabled(),
    workspace: workspaceDirectory(localPaths(root), instance),
    browser: {
      ...(browser ? { path: browser.program, installed: browser.installed } : {}),
      chosen: !!instance.browser,
    },
    connection: mode,
    site,
    ...(mode === "local" ? { addresses: networkAddresses(instance) } : {}),
    busy,
    ...(app.isPackaged ? { update: { version: app.getVersion(), step: state.step, ...("version" in state ? { latest: state.version } : {}) } } : {}),
  };
}

/** A reply while the window is not in front: a system notification that brings it back, and a flashing taskbar button. */
function announce(title: string, body: string): void {
  if (!window || (window.isVisible() && window.isFocused())) return;
  if (window.isVisible()) window.flashFrame(true);
  notify(title, body, show);
}

/** Whether a call comes from the page the window may show (the local console or the website), in its main frame. */
function fromAllowedPage(event: IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame || event.sender !== window?.webContents) return false;
  try {
    return new URL(frame.url).origin === allowedOrigin();
  } catch {
    return false;
  }
}

/** The page's calls for 设置 → 平台 → 客户端 (`DesktopClientBridge`): the same actions as the tray's. */
function answerPages(): void {
  const handle = (channel: string, run: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (!fromAllowedPage(event)) throw new Error("client_page_not_allowed");
      return run(event, ...args);
    });
  handle("client:state", () => clientState());
  handle("client:autostart", async (_event, on) => {
    if (typeof on !== "boolean") throw new Error("client_input_invalid");
    await startWithSignIn(on);
    refreshTray();
    return clientState();
  });
  handle("client:workspace", async () => {
    await chooseWorkspace();
    return clientState();
  });
  handle("client:browser", async (_event, auto) => {
    if (typeof auto !== "boolean") throw new Error("client_input_invalid");
    await chooseBrowser(auto);
    return clientState();
  });
  handle("client:extension", () => installExtension());
  handle("client:notify", (_event, title, body) => {
    if (typeof title !== "string" || typeof body !== "string") throw new Error("client_input_invalid");
    announce(title.slice(0, 100), body.slice(0, 300));
  });
  handle("client:password", async (_event, password) => {
    // The console's sign-in takes no longer password.
    if (typeof password !== "string" || !password || password.length > 4096) throw new Error("client_input_invalid");
    if (busy || mode !== "local") throw new Error("client_busy");
    instance = await setPassword(localPaths(root), instance, password);
    return clientState();
  });
  handle("client:connect", () => openConnect());
  handle("client:disconnect", () => disconnect());
  handle("client:update", async () => {
    if (!app.isPackaged) throw new Error("client_update_unavailable");
    const state = updates.state;
    if (state.step === "ready") void restartToUpdate();
    else if (state.step === "available") updates.openRelease();
    else {
      const checked = await updates.check();
      if (checked instanceof Error) throw checked;
      if (checked === "latest") return "latest";
    }
    return "started";
  });
}

/** The tray and the page show the same state; every change goes to both. */
function refreshTray(): void {
  const page = window?.webContents;
  if (page && !page.isDestroyed()) {
    try {
      if (new URL(page.getURL()).origin === allowedOrigin()) page.send("client:state", clientState());
    } catch {
      // No page yet.
    }
  }
  tray?.setContextMenu(
    Menu.buildFromTemplate([
      { label: "打开", click: () => show() },
      ...browserItem(),
      ...deviceItem(),
      mode === "local" ? { label: "连接网页…", click: () => openConnect() } : { label: "断开网页", click: () => void disconnect() },
      {
        label: "开机时启动",
        type: "checkbox",
        checked: autostartEnabled(),
        click: (item) => void startWithSignIn(item.checked).then(refreshTray),
      },
      { label: "工作目录…", click: () => void chooseWorkspace() },
      { label: "浏览器…", click: () => void chooseBrowser(false).catch((error: unknown) => report("没能换浏览器", error)) },
      ...updateItem(),
      { label: "打开日志文件夹", click: () => void shell.openPath(app.getPath("logs")) },
      { type: "separator" },
      { label: "退出", click: () => app.quit() },
    ]),
  );
}

/** 工作目录…: the folder the bot's files and commands use on this computer; whatever uses it starts again there. */
async function chooseWorkspace(): Promise<void> {
  if (busy) return;
  const current = workspaceDirectory(localPaths(root), instance);
  const options = { title: "工作目录", defaultPath: current, properties: ["openDirectory", "createDirectory"] as ("openDirectory" | "createDirectory")[] };
  const { canceled, filePaths } = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
  const chosen = filePaths[0];
  if (canceled || !chosen || chosen === current) return;
  busy = true;
  refreshTray();
  try {
    instance = await setWorkspace(localPaths(root), instance, chosen);
    await restartWork();
  } catch (error) {
    report("没能换工作目录", error);
  } finally {
    busy = false;
    refreshTray();
  }
}

/** Whatever works on this computer, the device or the bot here, starts again with the changed settings. */
async function restartWork(): Promise<void> {
  if (mode === "remote") {
    if (!device) return;
    await device.stop();
    device = undefined;
    await startDevice();
  } else if (host) await restartHost();
}

/** The bot starts again with its changed settings, and the window, signed in again, reloads where it was. */
async function restartHost(): Promise<void> {
  await stopHost();
  startHost();
  await ready();
  await signIn();
  if (mode !== "local" || !window) return;
  const current = window.webContents.getURL();
  await window.loadURL(current.startsWith(`${consoleOrigin(instance)}/`) ? current : consoleOrigin(instance));
}

/** 浏览器…: the browser the bot works in, picked by the person, or (`auto`) one found on this computer again. */
async function chooseBrowser(auto: boolean): Promise<void> {
  if (busy) return;
  let chosen: string | undefined;
  if (!auto) {
    const options = {
      title: "浏览器",
      ...(browser ? { defaultPath: browser.program } : {}),
      properties: ["openFile"] as "openFile"[],
      ...(process.platform === "win32" ? { filters: [{ name: "程序", extensions: ["exe"] }] } : {}),
    };
    const { canceled, filePaths } = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (canceled || !filePaths[0]) return;
    chosen = appExecutable(filePaths[0]);
    if (!browserProfile(chosen)) throw new Error("browser_not_supported");
  }
  if (chosen === instance.browser) return;
  busy = true;
  refreshTray();
  try {
    instance = await setBrowser(localPaths(root), instance, chosen);
    await lookForBrowser(chosen);
    await writeCapabilities(localPaths(root).state, tools);
    await restartWork();
  } finally {
    busy = false;
    refreshTray();
  }
}

/** The tray's update entry: checking, downloading, ready to install, or (macOS) to download by hand. */
function updateItem(): MenuItemConstructorOptions[] {
  if (!app.isPackaged) return [];
  const state = updates.state;
  if (state.step === "checking") return [{ label: "正在检查更新…", enabled: false }];
  if (state.step === "downloading") return [{ label: `正在下载 v${state.version}…`, enabled: false }];
  if (state.step === "ready") return [{ label: `重启以更新到 v${state.version}`, click: () => void restartToUpdate() }];
  if (state.step === "available") return [{ label: `下载 v${state.version}`, click: () => updates.openRelease() }];
  return [{ label: "检查更新", click: () => void updates.checkNow() }];
}

/** Starting with the person's sign-in keeps the bot answering; the first start turns it on once, later the tray decides. */
async function startWithSignIn(on: boolean): Promise<void> {
  await setAutostart(on, [HIDDEN]);
  await writeFile(join(root, "autostart-set"), "");
}

async function quit(): Promise<void> {
  await shutdown();
  // A quit, not an exit: a downloaded update installs on the app's quit event.
  app.quit();
}

/** The bot and the device stop before the installer replaces their files. */
async function restartToUpdate(): Promise<void> {
  if (quitting || !(await updates.downloadNewest()) || quitting) return;
  await shutdown();
  await updates.install();
}

async function shutdown(): Promise<void> {
  quitting = true;
  await Promise.all([device?.stop(), stopHost()]);
  // The device process reports its exit after this; with no tray left, nothing is drawn on a destroyed one.
  tray?.destroy();
  tray = undefined;
}

function fail(error: unknown): void {
  const code = error instanceof Error ? error.message : String(error);
  appLog(`failed to start: ${code}`);
  dialog.showErrorBox("AnonHub 没能启动", `${MESSAGES[code] ?? code}\n\n日志：${logPath("host")}`);
  app.exit(1);
}
