import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod/v4";

/** Whether the person ticked "Allow remote debugging for this browser instance"; the browser keeps it in its Local State. */
export async function remoteDebuggingAllowed(profile: string): Promise<boolean> {
  const state = await readFile(join(profile, "Local State"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const parsed = z.object({ devtools: z.object({ remote_debugging: z.object({ "user-enabled": z.boolean() }) }) }).safeParse(JSON.parse(state));
  return parsed.data?.devtools.remote_debugging["user-enabled"] ?? false;
}
