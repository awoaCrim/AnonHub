import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [vue()],
  // From the repository root every workspace's tests; from a workspace without its own config (`yarn test` runs each
  // one there), that workspace's own `tests/`.
  test: {
    // Times are written in the server's zone: one for every machine the tests run on.
    env: { TZ: "Asia/Shanghai" },
    include: ["{apps/*,core,packages/*,plugins/*,platforms/*,providers/*}/tests/**/*.{test,spec}.{ts,tsx,js}", "tests/**/*.{test,spec}.{ts,tsx,js}"],
    // A workspace package's build is loaded by Node, as in production: one instance of it for the tests and every other
    // build that imports it (2026-12-21: the console's AppError and Core's error codes came from two instances).
    server: { deps: { external: [/\/(?:apps|core|packages|plugins|platforms|providers)\/[^/]+\/(?:dist|lib)\//, /\/core\/dist\//] } },
  },
});
