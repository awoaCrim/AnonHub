import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import { newSecret, readPrivateFile, writeFileAtomic } from "@yesimbot/foundation";
import { defineExtension } from "koishi-plugin-yesimbot/kernel";

import { moduleConfig } from "./config.js";
import { Guard } from "./guard.js";
import { Masker } from "./masker.js";
import { privacyMiddleware } from "./middleware.js";
import { Privacy } from "./privacy.js";

/** Masks secrets and the personal data chosen in every model request, and puts them back in what the model answers. */
export const extension = defineExtension({
  moduleConfig,
  async start(ctx) {
    const root = resolve(ctx.baseDir, "data/yesimbot/privacy");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const masker = new Masker(await placeholderKey(resolve(root, "key")));
    const guard = ctx.config.model ? new Guard({ dir: resolve(root, "models"), source: ctx.config.modelSource, clock: ctx.clock }) : undefined;
    guard?.start();
    const privacy = new Privacy(ctx.config, masker, guard);
    return ctx.core.model.middleware(privacyMiddleware(() => privacy));
  },
});

/** The key placeholders are hashed with, kept so a value has the same placeholder after a restart (a provider's prompt cache stays good). */
async function placeholderKey(path: string): Promise<Buffer> {
  try {
    return Buffer.from((await readPrivateFile(path, { maxBytes: 256, mode0600: true })).toString("utf8").trim(), "base64url");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const key = newSecret();
    await writeFileAtomic(path, key);
    return Buffer.from(key, "base64url");
  }
}
