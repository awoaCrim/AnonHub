import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DeviceInvocation } from "@yesimbot/contracts";
import { systemClock } from "@yesimbot/foundation";
import { describe, expect, it } from "vitest";

import { sandboxDevice } from "../src/workspace/sandbox-device";
import { Workspace } from "../src/workspace/workspace";

const conversation = { tenantId: "11111111-1111-4111-8111-111111111111", botId: "bot", platform: "onebot", kind: "group", conversationId: "room" } as const;

const call = (capability: DeviceInvocation["capability"], method: string, input: unknown): DeviceInvocation => ({
  operationId: "22222222-2222-4222-8222-222222222222",
  capability,
  method,
  conversation,
  input,
  expiresAt: Date.now() + 60_000,
});

describe("the cloud sandbox as a computer", () => {
  it("keeps files in the conversation's directory and the shared one, answers with sandbox paths and runs commands there", async () => {
    const base = await mkdtemp(join(tmpdir(), "yesimbot-sandbox-device-"));
    const root = join(base, "own");
    const shared = join(base, "shared");
    // The workspace service makes the shared directory when it starts.
    await mkdir(shared);
    let workspace: Promise<Workspace> | undefined;
    const device = sandboxDevice(
      () => ({ root, shared, workspace: () => (workspace ??= Workspace.create({ root, shared, filesystem: {}, bash: { timeoutMs: 30_000 } })) }),
      systemClock(),
    );
    const data = (text: string) => Buffer.from(text).toString("base64");

    expect(await device.invoke(call("workspace.files", "write", { path: "a.txt", data: data("mine") }))).toEqual({
      status: "succeeded",
      output: { bytes: 4, path: "/home/workspace/a.txt" },
    });
    expect(await device.invoke(call("workspace.files", "write", { path: "/home/shared/b.txt", data: data("ours") }))).toMatchObject({ status: "succeeded" });
    expect(await readFile(join(shared, "b.txt"), "utf8")).toBe("ours");
    expect(await device.invoke(call("workspace.files", "read", { path: "/home/workspace/a.txt" }))).toMatchObject({
      status: "succeeded",
      output: { data: data("mine"), path: "/home/workspace/a.txt" },
    });
    expect(await device.invoke(call("workspace.files", "read", { path: "/etc/passwd" }))).toEqual({ status: "rejected", code: "path_outside_roots" });

    expect(await device.invoke(call("computer.shell", "exec", { command: "cat a.txt /home/shared/b.txt" }))).toMatchObject({
      status: "succeeded",
      output: { exitCode: 0, stdout: "mineours", cwd: "/home/workspace" },
    });
    expect(await device.invoke(call("computer.browser", "execute", {}))).toEqual({ status: "rejected", code: "capability_unavailable" });
  });
});
