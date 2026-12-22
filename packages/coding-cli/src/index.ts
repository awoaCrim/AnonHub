import { readFileSync } from "node:fs";

/** The built script as one file, to be written to the computer it runs on. */
export function codingScript(): string {
  return readFileSync(new URL("./coding.mjs", import.meta.url), "utf8");
}

export { parseObject } from "./jsonl.js";

export * from "./protocol.js";
