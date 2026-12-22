import { build } from "esbuild";

// The script Core puts on the user's computer: one file with nothing to install beside it, run by the client's own Node.
await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/coding.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel: "warning",
});
