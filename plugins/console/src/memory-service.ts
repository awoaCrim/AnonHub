import type { CoreService } from "koishi-plugin-yesimbot/kernel";

import type { Host } from "./host.js";

/** Core's memory library while Core runs: every conversation's notes, for the authenticated account holder. */
export function memoryService(ctx: Host): CoreService["memory"] | undefined {
  return (ctx.get("yesimbot") as CoreService | undefined)?.memory;
}
