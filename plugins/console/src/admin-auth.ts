import { scrypt as scryptCallback } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { DESKTOP_COMPATIBILITY } from "@yesimbot/contracts/platforms";
import { AppError, contentHash, errorFields, newSecret, safeEqual, serialize, systemClock, writeJsonAtomic, type Clock } from "@yesimbot/foundation";
import { z } from "zod";

import type { AccountStore } from "./accounts.js";
import type { Host } from "./host.js";
import { log } from "./log.js";

const scrypt = promisify(scryptCallback);

const COOKIE = "yesimbot_admin";
export interface AdminAuthConfig {
  enabled: boolean;
  credentialFile: string;
  sessionHours: number;
  publicOrigin?: string;
  additionalOrigins?: string[];
}

export interface AdminSession {
  username: string;
  expiresAt: number;
  role?: "owner" | "member";
  accountId?: string;
  version?: number;
}

/** `sessions.json`, next to the credential file. */
const SESSIONS = z.strictObject({
  sessions: z.array(
    z.strictObject({
      /** SHA-256 of the cookie's token; the token itself is only in the browser. */
      token: z.string().regex(/^[0-9a-f]{64}$/),
      username: z.string(),
      expiresAt: z.number(),
      role: z.enum(["owner", "member"]),
      accountId: z.string(),
      /** A member's account version at sign-in; disabling the account or a new password raises it. */
      version: z.number().optional(),
      /** SHA-256 of the owner's credential file at sign-in: a changed password ends the session at the next start. */
      credential: z.string().optional(),
    }),
  ),
});
type StoredSession = z.infer<typeof SESSIONS>["sessions"][number];

export interface AdminHttpContext {
  get(name: string): string;
  origin: string;
  secure: boolean;
  status: number;
  body: unknown;
  set(name: string, value: string): void;
}

/** Sign-ins last their whole `sessionHours`, across restarts of the host. */
export class AdminAuth {
  accounts?: AccountStore;
  private revocationListeners = new Set<() => void>();
  onRevocation(listener: () => void) {
    this.revocationListeners.add(listener);
    return () => this.revocationListeners.delete(listener);
  }
  async revokeAccount(id: string): Promise<void> {
    for (const [token, session] of this.sessions) if (session.accountId === id) this.sessions.delete(token);
    this.notifyRevocation();
    await this.save();
  }
  private notifyRevocation() {
    for (const listener of this.revocationListeners) listener();
  }
  async ownerUsername(): Promise<string> {
    const credential = JSON.parse(await readFile(this.credentialFile, "utf8"));
    if (typeof credential.username !== "string" || !credential.username) throw new Error("owner_unavailable");
    return credential.username;
  }
  /** The site's own address (`admin.publicOrigin`), when it is set. */
  publicOrigin?: string;
  private allowedOrigins = new Set<string>();
  /** By the SHA-256 of their tokens. */
  private sessions = new Map<string, Omit<StoredSession, "token">>();
  private readonly sessionsFile: string;
  private closed = false;
  private attempts = new Map<string, { count: number; until: number }>();
  constructor(
    readonly config: AdminAuthConfig,
    private credentialFile: string,
    readonly clock: Clock = systemClock(),
  ) {
    const parseOrigin = (value: string, field: string): string => {
      const origin = new URL(value);
      if (
        !/^https?:\/\/[^/?#\\\s*@]+\/?$/i.test(value) ||
        !["http:", "https:"].includes(origin.protocol) ||
        origin.hostname.includes("*") ||
        origin.username ||
        origin.password ||
        origin.pathname !== "/" ||
        origin.search ||
        origin.hash
      )
        throw new Error(`Administrator ${field} must be an HTTP(S) origin.`);
      return origin.origin;
    };
    if (config.publicOrigin) {
      this.publicOrigin = parseOrigin(config.publicOrigin, "publicOrigin");
      this.allowedOrigins.add(this.publicOrigin);
    }
    if (config.additionalOrigins?.length && !this.publicOrigin) throw new Error("Administrator additionalOrigins requires an explicit publicOrigin.");
    for (const origin of config.additionalOrigins ?? []) this.allowedOrigins.add(parseOrigin(origin, "additionalOrigins"));
    this.sessionsFile = join(dirname(credentialFile), "sessions.json");
    if (config.enabled) this.load();
  }

  /** Synchronous: the host already listens, and a request answered before this would find its session gone. */
  private load(): void {
    const text = readIfPresent(this.sessionsFile);
    if (text === undefined) return;
    let stored: StoredSession[];
    try {
      stored = SESSIONS.parse(JSON.parse(text)).sessions;
    } catch (error) {
      throw new AppError("data_invalid", { effect: "none", detail: `${this.sessionsFile}: unexpected format`, cause: error });
    }
    const owner = readIfPresent(this.credentialFile);
    const credential = owner === undefined ? undefined : contentHash(owner);
    for (const { token, ...session } of stored) {
      if (session.expiresAt <= this.clock.now()) continue;
      if (session.role === "owner" && (credential === undefined || session.credential !== credential)) continue;
      this.sessions.set(token, session);
    }
  }

  /** Writes the sessions as they are when its turn comes, so the last write always has the latest state. */
  private async save(): Promise<void> {
    try {
      await serialize(`console-sessions:${this.sessionsFile}`, async () => {
        if (this.closed) return;
        await writeJsonAtomic(this.sessionsFile, { sessions: [...this.sessions].map(([token, session]) => ({ token, ...session })) });
      });
    } catch (error) {
      // Sign-ins and sign-outs hold in this process; the file has the state before this one until the next write.
      log.error("sessions.save_failed", { file: this.sessionsFile, ...errorFields(error) });
    }
  }

  sessionFromCookie(cookie = ""): AdminSession | undefined {
    const token = cookieToken(cookie);
    if (!token) return;
    const session = this.sessions.get(token);
    if (!session) return;
    if (session.expiresAt <= this.clock.now()) {
      this.sessions.delete(token);
      return;
    }
    if (session.role !== "member") return session;
    // Not deleted on a mismatch: right after a start the accounts may still be loading.
    const member = this.accounts?.get(session.accountId);
    if (member?.enabled && member.version === session.version) return session;
  }

  sameOrigin(http: AdminHttpContext): boolean {
    const origin = http.get("origin");
    return !!origin && (this.publicOrigin ? this.allowedOrigins.has(origin) : origin === http.origin) && http.get("sec-fetch-site") !== "cross-site";
  }

  secureCookie(http: AdminHttpContext): boolean {
    // An explicit alias chooses its own cookie scheme even when TLS terminates upstream.
    const origin = http.get("origin");
    if (this.allowedOrigins.has(origin)) return origin.startsWith("https://");
    return this.publicOrigin ? this.publicOrigin.startsWith("https://") : http.secure;
  }

  requireOwner(http: AdminHttpContext): boolean {
    http.set("Cache-Control", "no-store");
    const session = this.sessionFromCookie(http.get("cookie"));
    if (this.config.enabled && session && session.role !== "member") return true;
    if (session?.role === "member") {
      http.status = 403;
      http.body = { message: "Owner access required." };
      return false;
    }
    http.status = 401;
    http.body = { message: "Administrator login required." };
    return false;
  }

  retryAfterSeconds(): number {
    const rate = this.attempts.get("login");
    return rate && rate.count >= 10 ? Math.max(0, Math.ceil((rate.until - this.clock.now()) / 1000)) : 0;
  }

  async login(username: unknown, password: unknown): Promise<string | undefined> {
    if (!this.config.enabled || typeof password !== "string" || !password || password.length > 4096) return;
    // Bound expensive password checks and memory even when requests have no trusted IP.
    const rate = this.attempts.get("login");
    if (this.retryAfterSeconds()) return;
    this.attempts.set("login", {
      count: rate && rate.until > this.clock.now() ? rate.count + 1 : 1,
      until: rate && rate.until > this.clock.now() ? rate.until : this.clock.now() + 60_000,
    });
    try {
      const member = await this.accounts?.authenticate(username, password);
      if (member) return await this.issue({ username: member.username, role: "member", accountId: member.id, version: member.version });
      const text = await readFile(this.credentialFile, "utf8");
      const credential = JSON.parse(text);
      if (
        credential.version !== 1 ||
        typeof credential.username !== "string" ||
        !credential.username ||
        typeof credential.salt !== "string" ||
        typeof credential.hash !== "string"
      )
        return;
      const salt = Buffer.from(credential.salt, "base64");
      const hash = Buffer.from(credential.hash, "base64");
      if (salt.length !== 16 || hash.length !== 64) return;
      const actual = (await scrypt(password, salt, 64)) as Buffer;
      if (!safeEqual(actual.toString("base64"), hash.toString("base64")) || (username !== undefined && username !== credential.username)) return;
      return await this.issue({ username: credential.username, role: "owner", accountId: "owner", credential: contentHash(text) });
    } catch {
      return;
    }
  }

  private async issue(identity: Omit<StoredSession, "token" | "expiresAt">): Promise<string> {
    this.attempts.clear();
    for (const [token, session] of this.sessions) if (session.expiresAt <= this.clock.now()) this.sessions.delete(token);
    if (this.sessions.size >= 128) this.sessions.delete(this.sessions.keys().next().value!);
    const token = newSecret(32);
    const hours = Math.min(168, Math.max(1, Number.isFinite(this.config.sessionHours) ? this.config.sessionHours : 12));
    this.sessions.set(contentHash(token), { ...identity, expiresAt: this.clock.now() + hours * 3600_000 });
    await this.save();
    return token;
  }

  async logout(cookie: string): Promise<void> {
    const token = cookieToken(cookie);
    const removed = token !== undefined && this.sessions.delete(token);
    this.notifyRevocation();
    if (removed) await this.save();
  }

  /** The console stops: its open streams end here; the sessions stay in their file for the next start. */
  close(): void {
    this.closed = true;
    this.sessions.clear();
    this.notifyRevocation();
    this.attempts.clear();
  }
}

export function installAdminAuth(ctx: Host, config: AdminAuthConfig, options: { onLogout?: () => void } = {}): AdminAuth {
  const auth = new AdminAuth(config, resolve(ctx.baseDir, config.credentialFile), ctx.clock);
  if (!config.enabled) {
    ctx.server.get("/yesimbot/admin/session", (http) => {
      http.set("Cache-Control", "no-store");
      http.body = { enabled: false, authenticated: false, desktop: DESKTOP_COMPATIBILITY };
    });
    return auth;
  }
  const status = (http: AdminHttpContext) => {
    http.set("Cache-Control", "no-store");
    const session = auth.sessionFromCookie(http.get("cookie"));
    return { enabled: true, authenticated: !!session, ...publicSession(session), desktop: DESKTOP_COMPATIBILITY };
  };
  ctx.server.get("/yesimbot/admin/session", (http) => {
    http.body = status(http);
  });
  ctx.server.post("/yesimbot/admin/login", async (http) => {
    http.set("Cache-Control", "no-store");
    if (!auth.sameOrigin(http)) {
      http.status = 403;
      http.body = { message: "Same-origin request required." };
      return;
    }
    let body: { username?: unknown; password?: unknown };
    try {
      body = await readAdminLoginBody(http);
    } catch {
      http.status = 400;
      http.body = { message: "Login requires a JSON object no larger than 8 KiB." };
      return;
    }
    const retryAfterSeconds = auth.retryAfterSeconds();
    if (retryAfterSeconds) {
      http.status = 429;
      http.set("Retry-After", String(retryAfterSeconds));
      http.body = { message: "Login temporarily limited. Try again later.", retryAfterSeconds };
      return;
    }
    const token = await auth.login(body?.username, body?.password);
    if (!token) {
      http.status = 401;
      http.body = { message: "Invalid administrator credentials." };
      return;
    }
    await auth.logout(http.get("cookie"));
    const session = auth.sessionFromCookie(`${COOKIE}=${token}`)!;
    http.set(
      "Set-Cookie",
      `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor((session.expiresAt - auth.clock.now()) / 1000)}${auth.secureCookie(http) ? "; Secure" : ""}`,
    );
    http.body = { enabled: true, authenticated: true, ...publicSession(session) };
  });
  ctx.server.post("/yesimbot/admin/logout", async (http) => {
    if (!auth.sameOrigin(http)) {
      http.status = 403;
      http.body = { message: "Same-origin request required." };
      return;
    }
    await auth.logout(http.get("cookie"));
    http.set("Cache-Control", "no-store");
    http.set("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${auth.secureCookie(http) ? "; Secure" : ""}`);
    http.body = { enabled: true, authenticated: false };
    options.onLogout?.();
  });
  ctx.on("dispose", () => auth.close());
  return auth;
}

export async function readAdminLoginBody(
  http: {
    get(name: string): string;
    request: object;
    req: IncomingMessage;
  },
  limit = 8192,
): Promise<{ username?: unknown; password?: unknown }> {
  if (http.get("content-type").split(";", 1)[0].trim().toLowerCase() !== "application/json") throw new Error("Invalid content type");
  let value = (http.request as { body?: unknown }).body;
  if (value === undefined) {
    const length = http.get("content-length");
    if (length && (!/^\d+$/.test(length) || Number(length) > limit)) throw new Error("Body too large");
    const raw = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const cleanup = () => {
        clearTimeout(timer);
        http.req.off("data", data);
        http.req.off("end", end);
        http.req.off("error", fail);
        http.req.off("aborted", aborted);
      };
      const fail = () => {
        cleanup();
        http.req.resume();
        reject(new Error("Invalid body"));
      };
      const aborted = () => fail();
      const data = (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > limit) {
          fail();
          return;
        }
        chunks.push(buffer);
      };
      const end = () => {
        cleanup();
        resolve(Buffer.concat(chunks).toString("utf8"));
      };
      const timer = setTimeout(fail, 10_000);
      http.req.on("data", data);
      http.req.once("end", end);
      http.req.once("error", fail);
      http.req.once("aborted", aborted);
    });
    value = JSON.parse(raw);
  } else if (Buffer.byteLength(JSON.stringify(value)) > limit) throw new Error("Body too large");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid login body");
  return value;
}

/** The key of a cookie's session: the SHA-256 of its token. */
function cookieToken(cookie: string): string | undefined {
  const token = cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  return token ? contentHash(token) : undefined;
}

function readIfPresent(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function publicSession(session?: AdminSession) {
  return session && { username: session.username, expiresAt: session.expiresAt, role: session.role ?? "owner", accountId: session.accountId ?? "owner" };
}
