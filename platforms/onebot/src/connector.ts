import type { IncomingMessage } from "node:http";

import { errorFields, logger, safeEqual } from "@yesimbot/foundation";
import { defineConnector } from "koishi-plugin-yesimbot/kernel";

import { OneBotAccount } from "./account.js";
import { moduleConfig, type Config } from "./config.js";
import { inboundFromEvent } from "./inbound.js";

/**
 * QQ over OneBot 11 (leave-koishi 6.5): NapCat, or an external implementation, dials `path` as a reverse WebSocket client, with its
 * `X-Self-ID` and `X-Client-Role: Universal`; the connector puts that QQ account online and hands each event to Core.
 * Without a configured `selfId` the account is whichever QQ NapCat signed in to (the console's QR login): `path` is
 * already this instance's secret, and a different QQ takes the previous one's place. Only `apps/server` runs it (the
 * Koishi adapter-onebot path was removed in leave-koishi stage 8).
 */
export const connector = defineConnector({
  moduleConfig,
  start(ctx) {
    let current: { account: OneBotAccount; off: () => void } | undefined;
    const accountOf = (selfId: string): OneBotAccount => {
      if (current?.account.selfId === selfId) return current.account;
      current?.account.detach();
      current?.off();
      const account: OneBotAccount = new OneBotAccount(selfId, {
        clock: ctx.clock,
        onEvent: (event) => {
          const inbound = inboundFromEvent(event, account, () => ctx.clock.now());
          if (!inbound) return;
          ctx.core.messenger.accept(inbound).catch((error: unknown) => log.warn("event.failed", { routeId: inbound.routeId, ...errorFields(error) }));
        },
        onPresence: (online) => ctx.presence(account, online),
      });
      current = { account, off: ctx.account(account) };
      return account;
    };
    if (ctx.config.selfId) accountOf(ctx.config.selfId);
    ctx.ws(
      ctx.config.path,
      // `admits` ran first: the header is a QQ number, and the configured one when there is one.
      (socket, request) => accountOf(header(request, "x-self-id")!).attach(socket),
      (request) => admits(ctx.config, request),
    );
    return () => current?.account.detach();
  },
});

const log = logger("onebot.connector");
const QQ_NUMBER = /^[1-9][0-9]{4,14}$/;

/**
 * Whether a connection is this account's OneBot client: its role, a QQ number (the configured one, if any), where it
 * came from (the built-in NapCat only straight over loopback), and the token, which an external one always needs.
 */
export function admits(config: Pick<Config, "selfId" | "token" | "mode">, request: IncomingMessage): boolean {
  const role = header(request, "x-client-role");
  const selfId = header(request, "x-self-id");
  if (role !== "Universal" || !selfId || !QQ_NUMBER.test(selfId) || (config.selfId !== undefined && selfId !== config.selfId)) {
    log.warn("connection.refused", { reason: role !== "Universal" ? "role" : "self_id" });
    return false;
  }
  if (config.mode === "external" ? !config.token : !direct(request)) {
    log.warn("connection.refused", { reason: config.mode === "external" ? "token" : "address" });
    return false;
  }
  if (!config.token) return true;
  const presented =
    header(request, "authorization")?.replace(/^(?:Bearer|Token)\s+/i, "") ?? new URL(request.url ?? "/", "http://host").searchParams.get("access_token") ?? "";
  const valid = safeEqual(presented, config.token);
  if (!valid) log.warn("connection.refused", { reason: "token" });
  return valid;
}

/** Straight from loopback: not through a proxy, which would be the public internet reaching in. */
function direct(request: IncomingMessage): boolean {
  const address = request.socket?.remoteAddress;
  return (
    (address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1") &&
    !["origin", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"].some((name) => request.headers[name] !== undefined)
  );
}

function header(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value[0] : value;
}
