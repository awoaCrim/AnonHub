import { app, dialog, shell } from "electron";
import { autoUpdater } from "electron-updater";

import { logFile } from "./log.js";

/** Where the releases are, as `publish` in electron-builder.yml says. */
const RELEASES = "https://github.com/awoaCrim/AnonHub/releases";
const CHECK_MS = 6 * 3600_000;
/**
 * macOS installs an update only into an app signed with a Developer ID; this one is signed ad hoc, so a newer version
 * is only pointed at, and downloaded by hand.
 */
const BY_HAND = process.platform === "darwin";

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

  constructor(private readonly changed: () => void) {}

  start(): void {
    const log = logFile("update");
    const line = (level: string) => (message: unknown) => log.write(`${new Date().toISOString()} ${level} ${String(message)}\n`);
    autoUpdater.logger = { info: line("info"), warn: line("warn"), error: line("error"), debug: () => undefined };
    autoUpdater.autoDownload = !BY_HAND;
    autoUpdater.on("update-available", (info) => this.set({ step: BY_HAND ? "available" : "downloading", version: info.version }));
    autoUpdater.on("update-downloaded", (info) => this.set({ step: "ready", version: info.version }));
    // A failed download is tried again at the next check.
    autoUpdater.on("error", () => {
      if (this.state.step === "downloading") this.set({ step: "idle" });
    });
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

  /** Runs the installer, silently, and starts the new version after it; the caller has already stopped the bot. */
  install(): void {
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

  private set(state: UpdateState): void {
    this.state = state;
    this.changed();
  }
}
