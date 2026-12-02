import { setBuiltinProgram, type BuiltinProgram } from "./builtin-programs.js";
import { configPathKey } from "./config/error.js";
import { isObject } from "./config/secrets.js";
import type { ConfigStore } from "./config/store.js";
import type { Host } from "./host.js";

/** A chat connector's entry in the config tree: its key (`~` while switched off) and its config with the secrets in place. */
export function connectorEntry(ctx: Host, module: string): { key: string; config: Record<string, unknown> } | undefined {
  const plugins = ctx.loader.config.plugins as Record<string, unknown>;
  for (const key of [module, `~${module}`]) {
    const config = plugins[key];
    if (isObject(config)) return { key, config };
  }
}

/**
 * Moves a chat connector between the backend built into this container and an external one (user, 2026-12-01).
 * External stops the built-in program first, so the two never serve the same
 * account at once, and starts it again when the setting cannot be saved; built-in saves first. `change` gives the
 * connector's new config, or `undefined` when it already is that. The store's update puts the connector back as it
 * was when the new config cannot be applied.
 */
export async function switchBackend(
  ctx: Host,
  store: ConfigStore,
  options: {
    module: string;
    program: BuiltinProgram;
    external: boolean;
    change: (config: Record<string, unknown>) => Record<string, unknown> | undefined;
  },
): Promise<void> {
  const save = async () => {
    const entry = connectorEntry(ctx, options.module);
    if (!entry) throw new Error("connector_missing");
    const next = options.change(entry.config);
    if (next) await store.update(store.revision(), configPathKey(entry.key), next);
  };
  if (!options.external) {
    await save();
    await setBuiltinProgram(options.program, true);
    return;
  }
  await setBuiltinProgram(options.program, false);
  await save().catch(async (error: unknown) => {
    await setBuiltinProgram(options.program, true);
    throw error;
  });
}
