import { defineConfig } from "vitest/config";

export default defineConfig({ test: { root: ".", include: ["tests/**/*.test.ts"], env: { TZ: "Asia/Shanghai" } } });
