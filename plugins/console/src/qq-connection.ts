import { newSecret } from "@yesimbot/foundation";

import { readAdminLoginBody, type AdminAuth } from "./admin-auth.js";
import { connectorEntry, switchBackend } from "./chat-backend.js";
import { ConfigStore } from "./config/store.js";
import type { Host } from "./host.js";
import type { QQPresence } from "./qq-presence.js";
import type { QQConnection } from "./shared/qq.js";

/** The QQ connector's module (`platforms/onebot`). */
const MODULE = "adapter-onebot";

/** Whether this instance's QQ comes from an external OneBot implementation rather than its built-in NapCat. */
export function qqExternal(ctx: Host): boolean {
  return connectorEntry(ctx, MODULE)?.config.mode === "external";
}

/**
 * Switches QQ between the built-in NapCat and an external OneBot implementation, which dials this site's reverse
 * WebSocket. Left running, the built-in NapCat would sign the same QQ in and the two would push each other out. The
 * token is made the first time and kept, so switching back and forth leaves the external client's settings working.
 * `externalOnly`: the desktop app, which has no NapCat of its own.
 */
export function installQQConnection(ctx: Host, auth: AdminAuth, presence: QQPresence, externalOnly = false): void {
  const store = new ConfigStore(ctx);
  const view = (): QQConnection => {
    const config = connectorEntry(ctx, MODULE)?.config;
    if (config?.mode !== "external") return { mode: "builtin" };
    return { mode: "external", path: String(config.path ?? ""), token: String(config.token ?? "") };
  };
  ctx.server.get("/yesimbot/qq/connection", (http) => {
    if (auth.requireOwner(http)) http.body = view();
  });
  ctx.server.post("/yesimbot/qq/connection", async (http) => {
    if (!auth.requireOwner(http)) return;
    if (!auth.sameOrigin(http)) {
      http.status = 403;
      return;
    }
    const { mode } = (await readAdminLoginBody(http, 1024).catch(() => ({}))) as { mode?: unknown };
    // The desktop app has no NapCat of its own.
    if (mode !== "external" && (mode !== "builtin" || externalOnly)) {
      http.status = 400;
      return;
    }
    try {
      await switchBackend(ctx, store, {
        module: MODULE,
        program: "napcat",
        external: mode === "external",
        change: (config) => {
          if ((config.mode === "external") === (mode === "external") && (mode === "builtin" || config.token)) return undefined;
          return { ...config, mode, ...(mode === "external" && !config.token ? { token: newSecret(32, { encoding: "hex" }) } : {}) };
        },
      });
      // NapCat's last word on the account no longer applies: the external client's link is the state now.
      if (mode === "external") presence.update({ offline: false });
      http.body = view();
    } catch {
      http.status = 502;
      http.body = { message: "qq_connection_switch_failed" };
    }
  });
}
