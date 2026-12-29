import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DeviceInvocation, OperationResult } from "@yesimbot/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { LocalShellDriver } from "../src/drivers/shell.js";

const conversation = (id: string) => ({
  tenantId: "11111111-1111-4111-8111-111111111111",
  botId: "bot",
  platform: "test",
  kind: "direct" as const,
  conversationId: id,
});
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function shell() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "shell-session-")));
  const driver = new LocalShellDriver(root);
  cleanups.push(
    () => rm(root, { recursive: true, force: true }),
    () => driver.close(),
  );
  const exec = async (input: Record<string, unknown>, chat = "a") => {
    const invocation: DeviceInvocation = {
      operationId: randomUUID(),
      capability: "computer.shell",
      method: "exec",
      expiresAt: Date.now() + 60_000,
      conversation: conversation(chat),
      input,
    };
    const result: OperationResult = await driver.methods.exec!.execute(invocation, new AbortController().signal);
    expect(result.status).toBe("succeeded");
    return (result as { output: { stdout: string; cwd: string; exitCode: number } }).output;
  };
  return { root, exec };
}

describe.skipIf(process.platform === "win32")("shell session", () => {
  it("carries the directory and exported variables from one command to the next, per conversation", async () => {
    const { root, exec } = await shell();
    await mkdir(join(root, "proj"));
    const first = await exec({ command: 'cd proj && export TOKEN_HINT="a b\'c" && echo "$WORKSPACE"', session: true });
    expect(first).toMatchObject({ stdout: `${root}\n`, cwd: join(root, "proj"), exitCode: 0 });
    expect(await exec({ command: 'pwd; echo "$TOKEN_HINT"', session: true })).toMatchObject({ stdout: `${join(root, "proj")}\na b'c\n` });
    // A failing command still saves where it got to; its exit code stays its own.
    expect(await exec({ command: "cd .. && false", session: true })).toMatchObject({ exitCode: 1, cwd: root });
    // An explicit cwd wins, and PWD follows it.
    expect(await exec({ command: 'echo "$PWD"', cwd: join(root, "proj"), session: true })).toMatchObject({ stdout: `${join(root, "proj")}\n` });
    // Another conversation has a session of its own.
    expect(await exec({ command: 'pwd; echo "[$TOKEN_HINT]"', session: true }, "b")).toMatchObject({ stdout: `${root}\n[]\n` });
    // The workspace and the client's Node are never taken from what an earlier command, or an earlier client, left.
    await exec({ command: "export WORKSPACE=/old/workspace YESIMBOT_NODE=/old/node", session: true });
    expect(await exec({ command: 'echo "$WORKSPACE $YESIMBOT_NODE"', session: true })).toMatchObject({ stdout: `${root} ${process.execPath}\n` });
    // Without `session` (an older server) nothing carries over.
    expect(await exec({ command: 'echo "[$TOKEN_HINT]"' })).toMatchObject({ stdout: "[]\n", cwd: root });
  });
});

describe.skipIf(process.platform === "win32")("shell environment", () => {
  it("hands commands the client's own Node, so Core's scripts run without a Node install", async () => {
    const { exec } = await shell();
    expect(await exec({ command: 'echo "$YESIMBOT_NODE"' })).toMatchObject({ stdout: `${process.execPath}\n`, exitCode: 0 });
  });
});
