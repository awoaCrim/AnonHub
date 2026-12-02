import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import { WEB_CHAT } from "@yesimbot/contracts/platforms";
import { errorFields, logger, readJson, writeJsonAtomic } from "@yesimbot/foundation";
import type { ChannelContext } from "koishi-plugin-yesimbot/kernel";

import type { Host } from "../host.js";
import type { ScheduleManager } from "./schedules.js";

const log = logger("yesimbot.console.heartbeat");

const HEARTBEAT = {
  title: "心跳",
  prompt: "照看交给你还没了结的事、你答应过的事，和主人在意的事。",
  purpose: "heartbeat",
  delivery: "silent",
  kind: "cron",
  cron: "*/30 * * * *",
} as const;

/**
 * Every instance comes with a heartbeat in its owner's web chat (user, 2026-12-02). It is made once, unless the web
 * chat already has one: pausing, changing or deleting it is the owner's choice and stays so.
 */
export function installDefaultHeartbeat(ctx: Host, conversation: () => Promise<ChannelContext>) {
  const made = resolve(ctx.baseDir, "data/console-admin/default-heartbeat.json");
  ctx.inject(["yesimbot", "yesimbotSchedule"], (scope) => {
    // A new instance gets it once it has a model to run on: Core starts again with that setting.
    if (!scope.yesimbot.config.chatModel) return;
    const manager = scope.get("yesimbotSchedule") as ScheduleManager;
    void (async () => {
      if (await readJson(made, { parse: (value) => value })) return;
      const existing = (await manager.list()).some((row) => row.purpose === "heartbeat" && row.platform === WEB_CHAT.platform);
      if (!existing) await manager.create(await conversation(), HEARTBEAT);
      await mkdir(dirname(made), { recursive: true });
      await writeJsonAtomic(made, { at: ctx.clock.now() });
      if (!existing) log.info("heartbeat.default_created");
    })().catch((error: unknown) => log.warn("heartbeat.default_failed", { ...errorFields(error) }));
  });
}
