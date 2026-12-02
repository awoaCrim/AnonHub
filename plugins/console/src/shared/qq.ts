/**
 * How QQ reaches this bot (user, 2026-12-01): the NapCat built into this instance,
 * or a OneBot 11 implementation the owner runs elsewhere, which dials `path` on this site with `token`.
 */
export interface QQConnection {
  mode: "builtin" | "external";
  /** The reverse WebSocket path, external only. */
  path?: string;
  token?: string;
}
