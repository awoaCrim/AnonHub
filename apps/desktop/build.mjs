import { cp } from "node:fs/promises";

import { build } from "esbuild";

// The main process, the window's preload script and the utility-process entries (the host, this computer as a website's device), each one CommonJS file beside the app; Electron is the runtime's own.
for (const entry of ["main", "preload", "host", "device"])
  await build({
    entryPoints: [`src/${entry}.ts`],
    outfile: `dist/${entry}.cjs`,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron", "original-fs"],
    logLevel: "warning",
  });

// The browser extension, which the app puts where the person's browser can load it (src/extension.ts).
await cp("../../packages/device-client/extension", "dist/extension", { recursive: true });
