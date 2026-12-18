import { describe, expect, it } from "vitest";

import { loginShellPath, mergePath, type RunShell } from "../src/shell-path.js";

const printing =
  (stdout: string, error: Error | null = null): RunShell =>
  (_shell, _args, _options, done) =>
    done(error, stdout);

describe("loginShellPath", () => {
  it("reads PATH from a non-interactive login shell", async () => {
    let seen: string[] = [];
    const run: RunShell = (_shell, args, _options, done) => {
      seen = args;
      done(null, "__ANONHUB_PATH__/opt/tools/bin:/usr/bin");
    };
    expect(await loginShellPath("/bin/zsh", run)).toBe("/opt/tools/bin:/usr/bin");
    expect(seen.slice(0, 2)).toEqual(["-l", "-c"]);
  });

  it("ignores what the profile prints before it", async () => {
    expect(await loginShellPath("/bin/zsh", printing("Welcome back\n__ANONHUB_PATH__/home/me/.local/bin:/usr/bin\n"))).toBe("/home/me/.local/bin:/usr/bin");
  });

  it("gives nothing when the shell fails or prints no PATH", async () => {
    expect(await loginShellPath("/bin/zsh", printing("", new Error("timeout")))).toBeUndefined();
    expect(await loginShellPath("/bin/zsh", printing("no mark here"))).toBeUndefined();
  });

  it("works with the real /bin/sh", async () => {
    expect(await loginShellPath("/bin/sh")).toMatch(/\/usr\/bin/);
  });
});

describe("mergePath", () => {
  it("puts the login shell's entries first and keeps the app's own once", () => {
    expect(mergePath("/Users/me/.local/bin:/usr/local/bin:/usr/bin", "/usr/bin:/bin:/usr/sbin:/sbin")).toBe(
      "/Users/me/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    );
  });

  it("keeps the app's PATH when the shell gave none", () => {
    expect(mergePath(undefined, "/usr/bin:/bin")).toBe("/usr/bin:/bin");
  });
});
