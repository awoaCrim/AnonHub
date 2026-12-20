import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

import { newSecret, readPrivateFile, writeFileAtomic } from "@yesimbot/foundation";
import { defineExtension } from "koishi-plugin-yesimbot/kernel";

import { moduleConfig } from "./config.js";
import { Guard } from "./guard.js";
import { Masker } from "./masker.js";
import { privacyMiddleware } from "./middleware.js";
import { Privacy, type PrivacySnapshot } from "./privacy.js";

/** Masks secrets and the personal data chosen in the requests of the model connections that chose it, and puts them back in what the model answers. */
export const extension = defineExtension({
  moduleConfig,
  async start(ctx) {
    const root = resolve(ctx.baseDir, "data/yesimbot/privacy");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const masker = new Masker(await placeholderKey(resolve(root, "key")), undefined, ctx.clock);
    // 设置 › 隐私 reads the snapshot again at most once a second, and right away when the model's state changes.
    const listeners = new Set<() => void>();
    let pending: (() => void) | undefined;
    const changed = () => {
      pending?.();
      pending = undefined;
      for (const listener of listeners) listener();
    };
    const changedSoon = () => {
      pending ??= ctx.setTimeout(changed, CHANGED_DEBOUNCE_MS);
    };
    const guard = ctx.config.model
      ? new Guard({ dir: resolve(root, "models"), source: ctx.config.modelSource, clock: ctx.clock, onChange: changed })
      : undefined;
    const privacy = new Privacy(ctx.config, masker, { guard, clock: ctx.clock, onMasked: changedSoon });
    guard?.start();
    ctx.provide("yesimbotPrivacy", {
      snapshot: () => privacy.snapshot(),
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      preview: (text: string) => privacy.preview(text),
    } satisfies PrivacyService);
    // Only the model connections that chose it (模型 › 连接 › 高级 › 隐私保护).
    const undo = ctx.core.model.middleware(
      privacyMiddleware(() => privacy),
      (provider) => provider.privacy === true,
    );
    return () => {
      pending?.();
      listeners.clear();
      undo();
    };
  },
});

const CHANGED_DEBOUNCE_MS = 1_000;

/** What the console reads as `yesimbotPrivacy`. */
export interface PrivacyService {
  snapshot(): PrivacySnapshot;
  subscribe(listener: () => void): () => void;
  /** A text as a request would send it; nothing is remembered or counted. */
  preview(text: string): Promise<string>;
}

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
