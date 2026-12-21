import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { systemClock } from "@yesimbot/foundation";
import { afterEach, expect, it, vi } from "vitest";

import { createRemoteFileTool } from "../src/workspace/remote-files.js";

const run = promisify(execFile);
const homes: string[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

/** A computer whose ssh runs the remote script with the local `sh`, the test's folder as the remote home. */
async function remote() {
  const home = await mkdtemp(join(tmpdir(), "yib-remote-"));
  homes.push(home);
  const commands: string[] = [];
  const operations: string[] = [];
  const invoke = vi.fn(async (_device: string, invocation: { operationId: string; input: { command: string } }) => {
    const command = invocation.input.command;
    commands.push(command);
    operations.push(invocation.operationId);
    const script = /^ssh -o BatchMode=yes -o ConnectTimeout=15 -- [\w.@-]+ '([^']*)'$/.exec(command)?.[1];
    if (script === undefined) throw new Error(`unexpected command: ${command}`);
    try {
      const { stdout, stderr } = await run("sh", ["-c", script], { env: { ...process.env, HOME: home }, maxBuffer: 4 * 1024 * 1024 });
      return { status: "succeeded", output: { exitCode: 0, stdout, stderr } };
    } catch (cause) {
      const failed = cause as { code?: number; stdout?: string; stderr?: string };
      return { status: "succeeded", output: { exitCode: failed.code, stdout: failed.stdout, stderr: failed.stderr } };
    }
  });
  const tool = createRemoteFileTool({ invoke } as never, { platform: "web", channelId: "c", type: "direct" } as never, () => "device", systemClock());
  let calls = 0;
  const call = (input: Record<string, unknown>) =>
    tool.execute!({ host: "web1", ...input } as never, { runtime: { id: "r" }, turnId: "t", toolCallId: `call-${++calls}`, messages: [] } as never) as Promise<
      Record<string, unknown>
    >;
  return { home, call, commands, operations };
}

it("reads, edits and writes a file on the host without quoting, keeping its mode", async () => {
  const { home, call, commands } = await remote();
  const path = join(home, 'it\'s "quoted" $HOME.conf');
  await writeFile(path, "server {\n  listen 80;\n  root '/var/www';\n}\n");
  await chmod(path, 0o640);
  const read = await call({ action: "read", path, offset: 1, limit: 2 });
  expect(read).toMatchObject({ text: "  listen 80;\n  root '/var/www';", lines: "1–3/5", size: 43 });
  expect(commands[0]).not.toContain("listen");
  expect(await call({ action: "edit", path, oldString: "listen 80;", newString: "listen 8080; # $PORT `x`" })).toMatchObject({
    written: true,
    replacements: 1,
  });
  expect(await readFile(path, "utf8")).toBe("server {\n  listen 8080; # $PORT `x`\n  root '/var/www';\n}\n");
  expect((await stat(path)).mode & 0o777).toBe(0o640);
  // Someone else changed it since: the write is refused, nothing is overwritten.
  await writeFile(path, "changed elsewhere\n");
  expect(await call({ action: "write", path, content: "mine\n" })).toMatchObject({ code: "remote_file_changed" });
  expect(await readFile(path, "utf8")).toBe("changed elsewhere\n");
});

it("creates a new file under ~/, refuses to overwrite one it has not read, and says what is missing", async () => {
  const { home, call } = await remote();
  expect(await call({ action: "write", path: "~/notes.txt", content: "第一行\n" })).toMatchObject({ written: true });
  expect(await readFile(join(home, "notes.txt"), "utf8")).toBe("第一行\n");
  await writeFile(join(home, "other.txt"), "keep\n");
  expect(await call({ action: "write", path: "~/other.txt", content: "x" })).toMatchObject({ code: "remote_read_before_write" });
  expect(await call({ action: "read", path: "~/missing.txt" })).toMatchObject({ code: "remote_file_not_found" });
  expect(await call({ action: "write", path: "~/no/such/dir.txt", content: "x" })).toMatchObject({ code: "remote_directory_missing" });
  expect(await call({ action: "edit", path: "~/notes.txt", oldString: "没有", newString: "x" })).toMatchObject({ code: "remote_edit_not_found" });
});

it("reads and writes files of up to 2 MiB in parts, each part its own operation", async () => {
  const { home, call, commands, operations } = await remote();
  const big = Array.from({ length: 40_000 }, (_, index) => `第 ${index} 行：日志内容`).join("\n");
  expect(Buffer.byteLength(big)).toBeGreaterThan(1024 * 1024);
  expect(await call({ action: "write", path: "~/big.log", content: big })).toMatchObject({ written: true, size: Buffer.byteLength(big) });
  expect(await readFile(join(home, "big.log"), "utf8")).toBe(big);
  expect(commands.length).toBeGreaterThan(1);
  expect(new Set(operations).size).toBe(operations.length);
  const read = await call({ action: "read", path: "~/big.log" });
  expect(read).toMatchObject({ size: Buffer.byteLength(big) });
  expect(read.text).toBe(big);
  expect(read).not.toHaveProperty("truncated");
  // Changed since that read: the last part is refused and the target keeps its content.
  await writeFile(join(home, "big.log"), "changed elsewhere\n");
  expect(await call({ action: "write", path: "~/big.log", content: big })).toMatchObject({ code: "remote_file_changed" });
  expect(await readFile(join(home, "big.log"), "utf8")).toBe("changed elsewhere\n");
});
