import { expect, it } from "vitest";

import { runShell } from "../src/instance-shell.js";

it("keeps a character whose bytes arrive in two reads", async () => {
  // 你 is e4 bd a0; the pause makes the pipe hand it over in two pieces.
  const result = await runShell("printf '\\344'; sleep 0.2; printf '\\275\\240'", "/", process.env);
  expect(result).toMatchObject({ exitCode: 0, output: "你" });
});
