import { mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { errorFields, isRecord, logger, newId, writeFileAtomic } from "@yesimbot/foundation";
import {
  AgentWechatError,
  agentWechatClient,
  type AgentWechatAccount,
  type AgentWechatClient,
  type AgentWechatOperation,
  type AgentWechatTarget,
} from "@yesimbot/wechat-transport";

import type { AdminAuth, AdminHttpContext } from "./admin-auth.js";
import type { Host } from "./host.js";
import type { WechatLoginAttempt, WechatLoginStatus, WechatQrCode } from "./shared/wechat.js";

const log = logger("console.wechat-login");

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "expired", "rejected", "needs_login"]);

/** The WeChat connector's module (`plugins/wechat-bridge`): the console signs in the daemon it speaks to. */
const BRIDGE = "adapter-wechat-bridge";

export interface WechatLoginConfig {
  enabled: boolean;
}

/** The daemon to sign in, and the daemon account the WeChat connector speaks for. */
export interface WechatDaemon {
  readonly api: AgentWechatClient;
  readonly account: string;
}

/**
 * Signs the bot's WeChat account in and out, on the daemon the connector's settings name at the moment: the built-in
 * one or an external one. The daemon has no list of running logins, so the one this console started is remembered in
 * a file: a console restart can still show its QR code.
 */
export class WechatLoginGateway {
  private starting?: Promise<WechatLoginStatus>;
  public constructor(
    private readonly daemon: () => Promise<WechatDaemon>,
    private readonly stateFile: string,
  ) {}

  public async status(): Promise<WechatLoginStatus> {
    let account: AgentWechatAccount | undefined;
    let api: AgentWechatClient;
    try {
      const daemon = await this.daemon();
      api = daemon.api;
      account = await api.findAccount(daemon.account);
    } catch (error) {
      log.warn("login.status_failed", { ...errorFields(error) });
      return { available: false, loggedIn: false, online: false };
    }
    const loggedIn = !!account?.authenticated && !!account.ownUsername;
    const status: WechatLoginStatus = {
      available: true,
      loggedIn,
      online: loggedIn && account?.connection === "online",
      ...(account?.ownUsername ? { accountId: account.ownUsername } : {}),
    };
    const operation = account && !loggedIn ? await this.operation(api, account.id) : undefined;
    return operation ? { ...status, login: attempt(operation) } : status;
  }

  /** Starts a login unless one is already waiting. Creates the daemon account the first time. */
  public start(): Promise<WechatLoginStatus> {
    this.starting ??= this.begin().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  public async qr(generation?: number): Promise<WechatQrCode | undefined> {
    const { api, account: alias } = await this.daemon();
    const account = await api.findAccount(alias);
    const operation = account ? await this.operation(api, account.id) : undefined;
    if (!account || !operation) return undefined;
    const current = attempt(operation).qrGeneration;
    if (current === undefined || (generation !== undefined && generation !== current)) return undefined;
    const png = await api.qr(account.id, operation.id, current);
    return { image: `data:image/png;base64,${Buffer.from(png).toString("base64")}`, generation: current };
  }

  public async cancel(): Promise<void> {
    const { api, account: alias } = await this.daemon();
    const account = await api.findAccount(alias);
    const operation = account ? await this.operation(api, account.id) : undefined;
    if (account && operation && !TERMINAL.has(operation.state)) await api.cancelOperation(account.id, operation.id);
  }

  public async logout(): Promise<void> {
    const { api, account: alias } = await this.daemon();
    const account = await api.findAccount(alias);
    if (!account) return;
    await api.logout(account.id, `yesimbot-logout:${newId()}`);
    await this.remember(undefined);
  }

  private async begin(): Promise<WechatLoginStatus> {
    const { api, account: alias } = await this.daemon();
    let account = await api.findAccount(alias);
    if (!account) {
      try {
        await api.createAccount(alias);
      } catch (error) {
        if (!(error instanceof AgentWechatError && error.code === "account_alias_conflict")) throw error;
      }
      account = await api.findAccount(alias);
      if (!account) throw new Error("wechat_account_unavailable");
    }
    if (account.authenticated) return this.status();
    const running = await this.operation(api, account.id);
    if (!running || TERMINAL.has(running.state)) {
      const operation = await api.login(account.id, `yesimbot-login:${newId()}`);
      await this.remember(operation.id);
    }
    return this.status();
  }

  private async operation(api: AgentWechatClient, account: string): Promise<AgentWechatOperation | undefined> {
    const id = await this.recalled();
    if (!id) return undefined;
    try {
      const operation = await api.operation(account, id);
      return operation.kind === "login" ? operation : undefined;
    } catch (error) {
      // Expired or from a reset daemon: forget it.
      if (error instanceof AgentWechatError && (error.status === 404 || error.status === 410)) await this.remember(undefined);
      return undefined;
    }
  }

  private async recalled(): Promise<string | undefined> {
    try {
      const value: unknown = JSON.parse(await readFile(this.stateFile, "utf8"));
      const id = value && typeof value === "object" ? (value as { operation?: unknown }).operation : undefined;
      return typeof id === "string" && /^[A-Za-z0-9_.:-]{1,200}$/.test(id) ? id : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn("login.state_unreadable", { file: this.stateFile, ...errorFields(error) });
      return undefined;
    }
  }

  private async remember(operation: string | undefined): Promise<void> {
    await mkdir(dirname(this.stateFile), { recursive: true, mode: 0o700 });
    await writeFileAtomic(this.stateFile, JSON.stringify(operation ? { operation } : {}) + "\n", { mode: 0o600 });
  }
}

export function installWechatLogin(ctx: Host, config: WechatLoginConfig, auth: AdminAuth): void {
  if (!config.enabled) return;
  const gateway = new WechatLoginGateway(() => bridgeDaemon(ctx), resolve(ctx.baseDir, "data/console-admin/wechat-login.json"));
  const allowed = (http: AdminHttpContext, write = false) => {
    if (!auth.requireOwner(http)) return false;
    if (write && !auth.sameOrigin(http)) {
      http.status = 403;
      http.body = { message: "Same-origin request required." };
      return false;
    }
    return true;
  };
  const unavailable = (http: AdminHttpContext) => {
    http.status = 502;
    http.body = { message: "微信服务暂时不可用" };
  };
  ctx.server.get("/yesimbot/wechat/status", async (http) => {
    if (allowed(http)) http.body = await gateway.status();
  });
  ctx.server.post("/yesimbot/wechat/login", async (http) => {
    if (!allowed(http, true)) return;
    try {
      http.body = await gateway.start();
    } catch (error) {
      if (error instanceof AgentWechatError && error.code === "operation_in_progress") {
        http.status = 409;
        http.body = { message: "已有一次登录正在进行" };
      } else unavailable(http);
    }
  });
  ctx.server.get("/yesimbot/wechat/qrcode", async (http) => {
    if (!allowed(http)) return;
    const raw = http.query.generation;
    const generation = typeof raw === "string" && /^[0-9]{1,6}$/.test(raw) ? Number(raw) : undefined;
    try {
      const code = await gateway.qr(generation);
      if (code) http.body = code;
      else {
        http.status = 404;
        http.body = { message: "二维码暂未就绪" };
      }
    } catch (error) {
      log.warn("login.qr_failed", { ...errorFields(error) });
      unavailable(http);
    }
  });
  ctx.server.post("/yesimbot/wechat/login/cancel", async (http) => {
    if (!allowed(http, true)) return;
    try {
      await gateway.cancel();
      http.body = await gateway.status();
    } catch (error) {
      log.warn("login.cancel_failed", { ...errorFields(error) });
      unavailable(http);
    }
  });
  ctx.server.post("/yesimbot/wechat/logout", async (http) => {
    if (!allowed(http, true)) return;
    try {
      await gateway.logout();
      http.status = 202;
      http.body = { accepted: true };
    } catch (error) {
      log.warn("login.logout_failed", { ...errorFields(error) });
      unavailable(http);
    }
  });
}

/** The daemon in the WeChat connector's settings as they stand, read through its own schema for the defaults. */
export async function bridgeDaemon(ctx: Host): Promise<WechatDaemon> {
  const plugins = ctx.loader.config.plugins as Record<string, unknown>;
  const raw = plugins[BRIDGE] ?? plugins[`~${BRIDGE}`] ?? {};
  const module = (await ctx.loader.resolve(BRIDGE))?.moduleConfig as { schema?: { parse(value: unknown): unknown } } | undefined;
  const settings = module?.schema?.parse(raw);
  if (!isRecord(settings) || typeof settings.account !== "string") throw new Error("wechat_bridge_unavailable");
  return { api: agentWechatClient(settings as unknown as AgentWechatTarget, ctx.baseDir, { timeoutMs: 15_000 }), account: settings.account };
}

function attempt(operation: AgentWechatOperation): WechatLoginAttempt {
  const result = operation.result ?? {};
  const waiting = operation.state === "awaiting_scan" || operation.state === "awaiting_approval";
  const problem =
    operation.state === "expired" || operation.state === "cancelled"
      ? "expired"
      : operation.state === "rejected"
        ? "rejected"
        : operation.state === "failed" || operation.state === "needs_login"
          ? result.code === "login_lan_challenge_failed"
            ? "lan"
            : "failed"
          : undefined;
  return {
    state: operation.state,
    ...(waiting && result.qrAvailable === true && Number.isSafeInteger(result.qrGeneration) ? { qrGeneration: result.qrGeneration as number } : {}),
    ...(waiting && typeof result.lanChallenge === "string" && result.lanChallenge ? { lan: true } : {}),
    ...(problem ? { problem } : {}),
  };
}
