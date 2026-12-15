import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { app, dialog, Notification, shell } from "electron";
import { autoUpdater } from "electron-updater";

import { writePrivate } from "./local.js";
import { logFile } from "./log.js";

/** Where the releases are, as `publish` in electron-builder.yml says. */
const RELEASES = "https://github.com/awoaCrim/AnonHub/releases";
const CHECK_MS = 6 * 3600_000;
/**
 * macOS installs an update only into an app signed with a Developer ID; this one is signed ad hoc, so a newer version
 * is only pointed at, and downloaded by hand.
 */
const BY_HAND = process.platform === "darwin";
/** The update being installed, written before the app quits for it, so the next start can say whether it took. */
const PENDING_FILE = "update-pending.json";

/**
 * idle: nothing newer, or not checked yet. downloading: a newer version, fetched in the background (only the changed
 * blocks where the release has a blockmap). ready: installed on restart, or on quit. available: macOS, to download.
 */
export type UpdateState = { readonly step: "idle" | "checking" } | { readonly step: "downloading" | "ready" | "available"; readonly version: string };

export type Checked = "latest" | "newer" | "busy" | Error;

/** The app's own updates, from the GitHub releases: checked at start and every six hours, and from the tray. */
export class Updates {
  state: UpdateState = { step: "idle" };
  /** The download the last check started, settled either way. */
  private download?: Promise<unknown>;

  constructor(
    private readonly root: string,
    private readonly changed: () => void,
    /** Restart into the downloaded version, as 重启以更新 does. */
    private readonly restart: () => void,
  ) {}

  start(): void {
    const log = logFile("update");
    const line = (level: string) => (message: unknown) => log.write(`${new Date().toISOString()} ${level} ${String(message)}\n`);
    autoUpdater.logger = { info: line("info"), warn: line("warn"), error: line("error"), debug: () => undefined };
    autoUpdater.autoDownload = !BY_HAND;
    autoUpdater.on("update-available", (info) => this.set({ step: BY_HAND ? "available" : "downloading", version: info.version }));
    // Said once per version, outside the tray, so the person learns of it without opening the menu.
    autoUpdater.on("update-downloaded", (info) => {
      const fresh = this.state.step !== "ready" || this.state.version !== info.version;
      this.set({ step: "ready", version: info.version });
      if (fresh) notify(`AnonHub v${info.version} 已下载`, "点这里重启并更新", this.restart);
    });
    // A failed download is tried again at the next check.
    autoUpdater.on("error", () => {
      if (this.state.step === "downloading") this.set({ step: "idle" });
    });
    void this.reportInstalled();
    void this.check();
    setInterval(() => void this.check(), CHECK_MS).unref();
  }

  /** 检查更新 in the tray: a newer version shows in the tray; the dialog says only when there is none, or the check failed. */
  async checkNow(): Promise<void> {
    const checked = await this.check();
    if (checked === "latest") await dialog.showMessageBox({ message: "已是最新版本", detail: `v${app.getVersion()}` });
    else if (checked instanceof Error) dialog.showErrorBox("没能检查更新", checked.message);
  }

  /**
   * Before a restart into the downloaded version: a newer release may have come out since it was downloaded, so check
   * once more and download that first. Whether a version is ready to install; a check that fails keeps the downloaded one.
   */
  async downloadNewest(): Promise<boolean> {
    if ((await this.check()) === "newer") await this.download;
    return this.state.step === "ready";
  }

  /**
   * Runs the installer, silently, and starts the new version after it; the caller has already stopped the bot. The
   * person is told now that the app comes back by itself, and on its next start whether the update took.
   */
  async install(): Promise<void> {
    if (this.state.step === "ready") {
      await writePrivate(join(this.root, PENDING_FILE), { from: app.getVersion(), to: this.state.version });
      notify(`正在更新到 v${this.state.version}`, "完成后 AnonHub 会自己打开");
    }
    let failed = false;
    const fail = () => (failed = true);
    autoUpdater.once("error", fail);
    autoUpdater.quitAndInstall(true, true);
    autoUpdater.off("error", fail);
    // The installer did not start: the old version starts again rather than leave the app without its bot.
    if (failed) {
      app.relaunch();
      app.quit();
    }
  }

  /** macOS: the release page of the newer version. */
  openRelease(): void {
    if (this.state.step === "available") void shell.openExternal(`${RELEASES}/tag/v${this.state.version}`);
  }

  /** A check from the app's page, which says the outcome itself. */
  async check(): Promise<Checked> {
    if (this.state.step === "checking" || this.state.step === "downloading") return "busy";
    const before = this.state;
    this.set({ step: "checking" });
    try {
      const result = await autoUpdater.checkForUpdates();
      // Handled by the error listener; a failed download is not a failed check.
      this.download = result?.downloadPromise?.catch(() => undefined);
      if (result?.isUpdateAvailable) return "newer";
      this.set(before.step === "checking" ? { step: "idle" } : before);
      return "latest";
    } catch (error) {
      this.set(before);
      return error instanceof Error ? error : new Error(String(error));
    }
  }

  /** The first start after `install`: whether the app is now the version it quit for. */
  private async reportInstalled(): Promise<void> {
    const path = join(this.root, PENDING_FILE);
    let pending: { from: string; to: string };
    try {
      pending = JSON.parse(await readFile(path, "utf8")) as { from: string; to: string };
    } catch {
      return;
    }
    await rm(path, { force: true });
    const now = app.getVersion();
    if (now === pending.to) notify(`AnonHub 已更新到 v${now}`, `原来是 v${pending.from}`);
    else notify(`AnonHub 没能更新到 v${pending.to}`, `仍是 v${now}，可以在托盘里再试一次`);
  }

  private set(state: UpdateState): void {
    this.state = state;
    this.changed();
  }
}

/** A system notification; where the system has none, nothing. */
function notify(title: string, body: string, click?: () => void): void {
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title, body });
  if (click) notification.on("click", click);
  notification.show();
}
