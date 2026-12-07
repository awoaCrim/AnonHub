import { resolve } from "node:path";

import { defineExtension } from "koishi-plugin-yesimbot/kernel";

import { moduleConfig } from "./config.js";
import { GoogleManager } from "./connector.js";
import { googleError } from "./errors.js";
import { GOOGLE_PLUGIN_ID, googlePlugin } from "./plugin.js";
import { sharedAppReader, usesSharedApp } from "./shared-app.js";
import { GoogleStore } from "./store.js";

/** Google OAuth connections and tools: the manager is provided as `yesimbotGoogle`, the tools register per conversation. */
export const extension = defineExtension({
  moduleConfig,
  async start(ctx) {
    const config = ctx.config;
    const tenant = await ctx.core.identity.tenantId();
    const store = await vault(resolve(ctx.baseDir, "data/yesimbot/google"), tenant);
    const shared = usesSharedApp();
    const manager = new GoogleManager(store, shared ? sharedAppReader() : config, ctx.clock, shared);
    let stopped = false;
    ctx.provide("yesimbotGoogle", manager);
    const plugin: Parameters<typeof ctx.core.agent.use>[0] = {
      id: GOOGLE_PLUGIN_ID,
      async setup(scope, bot) {
        if (stopped) return null;
        const resources = await ctx.core.resource.get(scope);
        return googlePlugin(manager, await ctx.core.identity.conversation({ ...scope, selfId: scope.selfId ?? bot.selfId }), (bytes, metadata) =>
          resources.artifacts.forTool("google").put(bytes, metadata),
        );
      },
    };
    // The tools come with the first connected account and go with the last: without one they only take room in every
    // prompt. Registering or dropping the plugin makes each conversation pick up the change on its next turn.
    let unregister: (() => void) | undefined;
    const sync = () => {
      const connected = !stopped && store.snapshot().accounts.length > 0;
      if (connected && !unregister) unregister = ctx.core.agent.use(plugin);
      else if (!connected && unregister) {
        unregister();
        unregister = undefined;
      }
    };
    const unwatch = store.onChange(sync);
    sync();
    return () => {
      stopped = true;
      unwatch();
      manager.close();
      sync();
    };
  },
});

// Loader can start the replacement before the previous plugin drains. Share one serialization
// queue for a vault throughout this process; a hot reload must never create competing writers.
const registryKey = Symbol.for("yesimbot.google.vaults.v1");

const processState = globalThis as unknown as Record<symbol, Vaults>;

const vaults = (processState[registryKey] ??= new Map());

type Vaults = Map<string, { tenant: string; store: Promise<GoogleStore> }>;

function vault(directory: string, tenant: string): Promise<GoogleStore> {
  const previous = vaults.get(directory);
  if (previous) {
    if (previous.tenant !== tenant) throw googleError("google_store_invalid", { detail: "tenant" });
    return previous.store;
  }
  const store = GoogleStore.open(directory, tenant);
  const entry = { tenant, store };
  vaults.set(directory, entry);
  void store.catch(() => {
    if (vaults.get(directory) === entry) vaults.delete(directory);
  });
  return store;
}
