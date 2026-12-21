import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createBashToolSet } from "../src/workspace/bash-tool";
import { Workspace } from "../src/workspace/workspace";

async function createWorkspace(): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), "yesimbot-bash-tool-"));
  return Workspace.create({ root, shared: join(root, "..", "shared"), filesystem: {}, bash: { timeoutMs: 30_000 } });
}

type BackendCall = { command: string; options?: { cwd?: string; signal?: AbortSignal } };

function createFakeBackend(output = { stdout: "out", stderr: "err", exitCode: 7 }) {
  const calls: BackendCall[] = [];
  const reads: string[] = [];
  const writes: Array<readonly { path: string; content: string }[]> = [];
  const files = new Map<string, string>();

  return {
    calls,
    reads,
    writes,
    backend: {
      async executeCommand(command: string, options?: BackendCall["options"]) {
        calls.push({ command, options });
        return output;
      },
      async readFile(path: string) {
        reads.push(path);
        return files.get(path) ?? "";
      },
      async writeFiles(nextFiles: readonly { path: string; content: string }[]) {
        writes.push(nextFiles);
        for (const file of nextFiles) files.set(file.path, file.content);
      },
    },
  };
}

function toolByName(tools: Awaited<ReturnType<typeof createBashToolSet>>, name: string) {
  const tool = tools.find((candidate) => candidate.name === name);
  expect(tool).toBeDefined();
  return tool!;
}

describe("bash-tool adapter", () => {
  it("asks what each bash command is for, and runs one left without it", async () => {
    const workspace = await createWorkspace();
    const schema = toolByName(await createBashToolSet(workspace), "bash").inputSchema as { safeParse(value: unknown): { success: boolean } };
    expect(schema.safeParse({ command: "ls" }).success).toBe(true);
    expect(schema.safeParse({ description: "列出文件", command: "ls" }).success).toBe(true);
  });

  it("returns named AgentTools from bash-tool", async () => {
    const workspace = await createWorkspace();
    const tools = await createBashToolSet(workspace);

    expect(tools.map((tool) => tool.name).sort()).toEqual(["bash", "edit_file", "read_file", "write_file"]);
  });

  it("reads and writes through the same virtual filesystem used by bash", async () => {
    const workspace = await createWorkspace();
    const tools = await createBashToolSet(workspace);
    const writeFile = tools.find((tool) => tool.name === "write_file");
    const readFile = tools.find((tool) => tool.name === "read_file");
    const bash = tools.find((tool) => tool.name === "bash");

    expect(writeFile?.execute).toBeTypeOf("function");
    expect(readFile?.execute).toBeTypeOf("function");
    expect(bash?.execute).toBeTypeOf("function");

    await writeFile!.execute!({ path: "note.txt", content: "hello\n" }, {} as never);
    const readResult = await readFile!.execute!({ path: "note.txt" }, {} as never);
    const bashResult = await bash!.execute!({ command: "cat note.txt" }, {} as never);

    expect(readResult).toEqual({ content: "hello\n" });
    expect(bashResult).toMatchObject({ stdout: "hello\n", exitCode: 0 });
  });

  it("combines the agent abort signal with the command timeout signal", async () => {
    const workspace = await createWorkspace();
    const exec = vi.spyOn(workspace.bash, "exec").mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
    const tools = await createBashToolSet(workspace);
    const bash = tools.find((tool) => tool.name === "bash");
    const abortController = new AbortController();

    expect(bash?.execute).toBeTypeOf("function");
    exec.mockClear();

    await bash!.execute!({ command: "pwd" }, { abortSignal: abortController.signal } as never);

    const signal = exec.mock.calls[0]?.[1]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal).not.toBe(abortController.signal);

    abortController.abort();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(signal?.aborted).toBe(true);
  });

  it("passes structured cwd and abort data through the backend", async () => {
    const output = { stdout: "o".repeat(30_001), stderr: "e".repeat(30_001), exitCode: 0 };
    const sandbox = createFakeBackend(output);
    const sandboxTools = await createBashToolSet({ backend: sandbox.backend, destination: "/sandbox/workspace" });
    sandbox.calls.length = 0;
    const sandboxAbort = new AbortController();

    const sandboxResult = await toolByName(sandboxTools, "bash").execute!({ command: "printf sandbox" }, { abortSignal: sandboxAbort.signal } as never);

    expect(sandboxResult).toMatchObject({
      exitCode: 0,
      stdout: expect.stringContaining("[stdout truncated: 1 characters removed]"),
      stderr: expect.stringContaining("[stderr truncated: 1 characters removed]"),
    });
    expect(sandbox.calls).toEqual([{ command: "printf sandbox", options: { cwd: "/sandbox/workspace", signal: sandboxAbort.signal } }]);

    sandboxAbort.abort();
    expect(sandbox.calls[0]?.options?.signal?.aborted).toBe(true);
  });

  it("reads and writes through a custom backend", async () => {
    const sandbox = createFakeBackend();
    const tools = await createBashToolSet({ backend: sandbox.backend, destination: "/sandbox/workspace" });

    const writeResult = await toolByName(tools, "write_file").execute!({ path: "note.txt", content: "sandbox" }, {} as never);
    expect(writeResult).toEqual({ success: true });
    await expect(toolByName(tools, "read_file").execute!({ path: "note.txt" }, {} as never)).resolves.toEqual({ content: "sandbox" });
  });
});

describe("editFile tool", () => {
  it("replaces the first occurrence of oldString with newString", async () => {
    const workspace = await createWorkspace();
    const tools = await createBashToolSet(workspace);
    const writeFile = toolByName(tools, "write_file");
    const editFile = toolByName(tools, "edit_file");
    const readFile = toolByName(tools, "read_file");

    await writeFile.execute!({ path: "test.txt", content: "hello world" }, {} as never);
    const result = await editFile.execute!({ path: "/home/workspace/test.txt", oldString: "world", newString: "earth" }, {} as never);

    expect(result).toMatchObject({ success: true, replacements: 1 });
    const read = await readFile.execute!({ path: "test.txt" }, {} as never);
    expect(read).toEqual({ content: "hello earth" });
  });

  it("fails when oldString is not found", async () => {
    const workspace = await createWorkspace();
    const tools = await createBashToolSet(workspace);
    const writeFile = toolByName(tools, "write_file");
    const editFile = toolByName(tools, "edit_file");

    await writeFile.execute!({ path: "test.txt", content: "hello world" }, {} as never);
    const result = await editFile.execute!({ path: "/home/workspace/test.txt", oldString: "missing", newString: "x" }, {} as never);

    expect(result).toMatchObject({ success: false, error: expect.stringContaining("not found") });
  });

  it("fails when oldString matches multiple times without replaceAll", async () => {
    const workspace = await createWorkspace();
    const tools = await createBashToolSet(workspace);
    const writeFile = toolByName(tools, "write_file");
    const editFile = toolByName(tools, "edit_file");

    await writeFile.execute!({ path: "test.txt", content: "aaa" }, {} as never);
    const result = await editFile.execute!({ path: "/home/workspace/test.txt", oldString: "a", newString: "b" }, {} as never);

    expect(result).toMatchObject({ success: false, error: expect.stringContaining("3 times") });
  });

  it("replaces all occurrences when replaceAll is true", async () => {
    const workspace = await createWorkspace();
    const tools = await createBashToolSet(workspace);
    const writeFile = toolByName(tools, "write_file");
    const editFile = toolByName(tools, "edit_file");
    const readFile = toolByName(tools, "read_file");

    await writeFile.execute!({ path: "test.txt", content: "aaa" }, {} as never);
    const result = await editFile.execute!({ path: "/home/workspace/test.txt", oldString: "a", newString: "b", replaceAll: true }, {} as never);

    expect(result).toMatchObject({ success: true, replacements: 3 });
    const read = await readFile.execute!({ path: "test.txt" }, {} as never);
    expect(read).toEqual({ content: "bbb" });
  });

  it("fails when file does not exist", async () => {
    const workspace = await createWorkspace();
    const tools = await createBashToolSet(workspace);
    const editFile = toolByName(tools, "edit_file");

    const result = await editFile.execute!({ path: "/home/workspace/nonexistent.txt", oldString: "a", newString: "b" }, {} as never);

    expect(result).toMatchObject({ success: false, error: expect.stringContaining("not found") });
  });

  it("fails when oldString equals newString", async () => {
    const workspace = await createWorkspace();
    const tools = await createBashToolSet(workspace);
    const writeFile = toolByName(tools, "write_file");
    const editFile = toolByName(tools, "edit_file");

    await writeFile.execute!({ path: "test.txt", content: "hello" }, {} as never);
    const result = await editFile.execute!({ path: "/home/workspace/test.txt", oldString: "hello", newString: "hello" }, {} as never);

    expect(result).toMatchObject({ success: false, error: expect.stringContaining("identical") });
  });

  it("resolves relative paths against cwd", async () => {
    const workspace = await createWorkspace();
    const tools = await createBashToolSet(workspace);
    const writeFile = toolByName(tools, "write_file");
    const editFile = toolByName(tools, "edit_file");
    const readFile = toolByName(tools, "read_file");

    await writeFile.execute!({ path: "rel.txt", content: "foo bar" }, {} as never);
    const result = await editFile.execute!({ path: "rel.txt", oldString: "foo", newString: "baz" }, {} as never);

    expect(result).toMatchObject({ success: true, replacements: 1 });
    const read = await readFile.execute!({ path: "rel.txt" }, {} as never);
    expect(read).toEqual({ content: "baz bar" });
  });

  it("inserts newString literally, including String#replace dollar patterns", async () => {
    const sandbox = createFakeBackend();
    const tools = await createBashToolSet({ backend: sandbox.backend, destination: "/w" });
    const editFile = toolByName(tools, "edit_file");
    const read = (path: string) => sandbox.backend.readFile(path);

    await sandbox.backend.writeFiles([{ path: "/w/a.sh", content: "IFS=OLD\necho done\n" }]);
    await expect(editFile.execute!({ path: "a.sh", oldString: "IFS=OLD", newString: "IFS=$'\\n'" }, {} as never)).resolves.toMatchObject({
      success: true,
      replacements: 1,
      diff: "--- a/a.sh\n+++ b/a.sh\n@@ -1,2 +1,2 @@\n-IFS=OLD\n+IFS=$'\\n'\n echo done",
    });
    await expect(read("/w/a.sh")).resolves.toBe("IFS=$'\\n'\necho done\n");

    await sandbox.backend.writeFiles([{ path: "/w/compose.yaml", content: "a: X\nb: X\n" }]);
    await expect(
      editFile.execute!({ path: "compose.yaml", oldString: "X", newString: "$$HOME $& $` $1", replaceAll: true }, {} as never),
    ).resolves.toMatchObject({
      success: true,
      replacements: 2,
    });
    await expect(read("/w/compose.yaml")).resolves.toBe("a: $$HOME $& $` $1\nb: $$HOME $& $` $1\n");
  });

  it("refuses an empty oldString without writing", async () => {
    const sandbox = createFakeBackend();
    await sandbox.backend.writeFiles([{ path: "/w/file.txt", content: "keep" }]);
    const tools = await createBashToolSet({ backend: sandbox.backend, destination: "/w" });
    sandbox.writes.length = 0;

    const result = await toolByName(tools, "edit_file").execute!({ path: "file.txt", oldString: "", newString: "x" }, {} as never);

    expect(result).toMatchObject({ success: false, error: expect.stringContaining("must not be empty") });
    expect(sandbox.writes).toEqual([]);
  });

  it("works through a custom backend", async () => {
    const sandbox = createFakeBackend();
    await sandbox.backend.writeFiles([{ path: "/sandbox/workspace/file.txt", content: "alpha beta gamma" }]);
    const tools = await createBashToolSet({ backend: sandbox.backend, destination: "/sandbox/workspace" });
    sandbox.writes.length = 0;

    const result = await toolByName(tools, "edit_file").execute!({ path: "/sandbox/workspace/file.txt", oldString: "beta", newString: "delta" }, {} as never);

    expect(result).toMatchObject({ success: true, replacements: 1 });
    expect(sandbox.reads).toContain("/sandbox/workspace/file.txt");
    const written = sandbox.writes.find((w) => w.some((f) => f.path === "/sandbox/workspace/file.txt"));
    expect(written).toBeDefined();
    expect(written![0]!.content).toBe("alpha delta gamma");
  });
});
