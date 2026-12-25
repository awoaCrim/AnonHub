import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { z } from "zod/v4";

/** The `name` in `extension/manifest.json`. */
const EXTENSION_NAME = "AnonHub";

/** What a browser keeps about its extensions; Windows and macOS have it in the second file. */
const PREFERENCES = ["Preferences", "Secure Preferences"];

const manifestSchema = z.object({ name: z.string() });

/** An extension loaded from a folder has an absolute `path` and no `manifest`; a removed one has no `path`. */
const preferencesSchema = z.object({
  extensions: z.object({
    settings: z.record(
      z.string(),
      z
        .object({ path: z.string().optional(), disable_reasons: z.array(z.number()).optional(), manifest: manifestSchema.optional().catch(undefined) })
        .catch({}),
    ),
  }),
});

/** Whether this client's extension is installed and switched on in any profile of the browser with this user data directory. */
export async function extensionInstalled(userData: string): Promise<boolean> {
  const folders = await readdir(userData, { withFileTypes: true }).catch(absent([]));
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    for (const file of PREFERENCES) {
      const preferences = await readFile(join(userData, folder.name, file), "utf8").catch(absent("{}"));
      const settings = preferencesSchema.safeParse(JSON.parse(preferences)).data?.extensions.settings ?? {};
      for (const { path, disable_reasons: disabled, manifest } of Object.values(settings)) {
        if (!path || disabled?.length) continue;
        const found = manifest ?? (isAbsolute(path) ? await manifestIn(path) : undefined);
        if (found?.name === EXTENSION_NAME) return true;
      }
    }
  }
  return false;
}

async function manifestIn(folder: string) {
  return manifestSchema.safeParse(JSON.parse(await readFile(join(folder, "manifest.json"), "utf8").catch(absent("{}")))).data;
}

/** A catch handler: `value` for what is not there. */
function absent<T>(value: T) {
  return (error: NodeJS.ErrnoException): T => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return value;
    throw error;
  };
}
