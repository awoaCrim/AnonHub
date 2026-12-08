import { agentWechatClient } from "@yesimbot/wechat-transport";

import { readAdminLoginBody, type AdminAuth } from "./admin-auth.js";
import { connectorEntry, switchBackend } from "./chat-backend.js";
import { isObject } from "./config/secrets.js";
import { ConfigStore } from "./config/store.js";
import type { Host } from "./host.js";
import type { WechatConnection } from "./shared/wechat.js";

/** The WeChat connector's module (`plugins/wechat-bridge`). */
const MODULE = "adapter-wechat-bridge";

/** agent-wechat's owner token: what `readTokenFile` accepts for the built-in one. */
const TOKEN = /^[\x21-\x7e]{32,1024}$/;

/**
 * Switches WeChat between the built-in agent-wechat and one the owner runs elsewhere. External stops the built-in
 * daemon first, so the connector and the console's login both reach only the external one. Its address and token stay
 * in the connector's settings when switching back, ready for the next switch. `externalOnly`: the desktop app, which
 * has no agent-wechat of its own.
 */
export function installWechatConnection(ctx: Host, auth: AdminAuth, externalOnly = false): void {
  const store = new ConfigStore(ctx);
  const view = (): WechatConnection => {
    const config = connectorEntry(ctx, MODULE)?.config;
    const external = isObject(config?.external) ? config.external : {};
    return {
      mode: config?.mode === "external" ? "external" : "builtin",
      ...(typeof external.endpoint === "string" && external.endpoint ? { endpoint: external.endpoint } : {}),
      token: typeof external.token === "string" && !!external.token,
    };
  };
  ctx.server.get("/yesimbot/wechat/connection", (http) => {
    if (auth.requireOwner(http)) http.body = view();
  });
  ctx.server.post("/yesimbot/wechat/connection", async (http) => {
    if (!auth.requireOwner(http)) return;
    if (!auth.sameOrigin(http)) {
      http.status = 403;
      return;
    }
    const body = (await readAdminLoginBody(http, 4096).catch(() => ({}))) as { mode?: unknown; endpoint?: unknown; token?: unknown };
    const external = body.mode === "external";
    const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : undefined;
    const token = typeof body.token === "string" && body.token.trim() ? body.token.trim() : undefined;
    const stored = view();
    const address = endpoint || stored.endpoint;
    const refused =
      (body.mode !== "builtin" || externalOnly) && !external
        ? "wechat_connection_invalid"
        : !external
          ? undefined
          : !address || !reachable(address)
            ? "wechat_endpoint_invalid"
            : (token !== undefined && !TOKEN.test(token)) || (!token && !stored.token)
              ? "wechat_token_invalid"
              : undefined;
    if (refused) {
      http.status = 400;
      http.body = { message: refused };
      return;
    }
    try {
      await switchBackend(ctx, store, {
        module: MODULE,
        program: "agent-wechat",
        external,
        change: (config) => {
          const current = isObject(config.external) ? config.external : {};
          const next = external
            ? { ...config, mode: "external", external: { ...current, ...(endpoint ? { endpoint } : {}), ...(token ? { token } : {}) } }
            : { ...config, mode: "builtin" };
          return JSON.stringify(next) === JSON.stringify(config) ? undefined : next;
        },
      });
      http.body = view();
    } catch {
      http.status = 502;
      http.body = { message: "wechat_connection_switch_failed" };
    }
  });
}

/** An address the connector can use: https, or plain http only over loopback (a tunnel), as the client requires. */
function reachable(endpoint: string): boolean {
  try {
    agentWechatClient({ mode: "external", endpoint: "", tokenFile: "", external: { endpoint, token: "" } }, "");
    return true;
  } catch {
    return false;
  }
}
