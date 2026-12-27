import { defineConfig } from "vitest/config";

// A scenario is several conversations with a real model; a few scenarios run side by side, each on bots of its own.
export default defineConfig({
  test: { root: ".", include: ["evals/**/*.eval.ts"], env: { TZ: "Asia/Shanghai" }, testTimeout: 3_600_000, maxConcurrency: 3 },
});
