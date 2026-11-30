import { join } from "node:path";

import { parseConfig } from "@yesimbot/foundation";
import { defineExtension } from "koishi-plugin-yesimbot/kernel";

import { moduleConfig } from "./config.js";
import { StickerDescriber } from "./describer.js";
import { StickerFileStore } from "./files.js";
import { StickerManager } from "./manager.js";
import { StickerStore } from "./store.js";
import { SqliteStickerTable } from "./table.js";

/** Sticker files live under `<baseDir>/data/yesimbot/sticker-manager/files`. */
const STICKER_STORAGE_PATH = "data/yesimbot/sticker-manager";

/** Providers register their models after the modules start; the first description pass waits for them. */
const DESCRIBE_DELAY_MS = 30_000;

/** Stickers: the SQLite table, the files, one agent plugin registered with Core and the writer of missing descriptions. */
export const extension = defineExtension({
  moduleConfig,
  parse: (raw) => parseConfig(moduleConfig, raw ?? {}),
  async start(ctx) {
    const files = new StickerFileStore(join(ctx.baseDir, STICKER_STORAGE_PATH, "files"));
    const store = new StickerStore(new SqliteStickerTable(), files, ctx.clock);
    const manager = new StickerManager(ctx.config, store, {
      resources: (scope) => ctx.core.resource.get(scope),
      conversation: (scope) => ctx.core.identity.conversation(scope),
    });
    await manager.start();
    const unregister = ctx.core.agent.use(manager);
    // The console's recycle bin.
    ctx.provide("yesimbotStickers", {
      listTrashed: () => store.listTrashed(),
      restore: (scopeKey: string, id: string) => store.restore(scopeKey, id),
      purge: (scopeKey: string, id: string) => store.purgeTrashed(scopeKey, id),
      image: (scopeKey: string, id: string) => store.readTrashed(scopeKey, id),
    });

    // A picture without a description gets one from a model that reads pictures (the configured one, else the auxiliary
    // model), one at a time; what is still missing after a restart is picked up again.
    const abort = new AbortController();
    const describeModel = ctx.config.describeModel;
    const describer = new StickerDescriber(store, () =>
      describeModel ? { ...ctx.core.model.resolveChatModel(describeModel), chosen: true } : ctx.core.model.resolveAuxiliaryModel("utility"),
    );
    const describe = () => void describer.run(abort.signal);
    const cancelTimer = ctx.setTimeout(describe, DESCRIBE_DELAY_MS);
    // A model that was not there at the first pass may arrive later.
    const offRegistry = ctx.on("yesimbot/model-registry-changed", describe);

    return async () => {
      abort.abort();
      cancelTimer();
      offRegistry();
      await manager.stop();
      unregister();
    };
  },
});
