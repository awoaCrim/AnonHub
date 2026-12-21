import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { formatBashInstructions, formatWorkspacePrompt } from "../src/workspace/prompt";
import { Workspace } from "../src/workspace/workspace";

describe("each conversation's own sandbox directory and the instance's shared one", () => {
  it("keeps /home/workspace to one conversation and shows /home/shared to every one", async () => {
    const base = await mkdtemp(join(tmpdir(), "yesimbot-shared-workspace-"));
    const shared = join(base, "shared");
    const first = await Workspace.create({ root: join(base, "a"), shared, filesystem: {}, bash: { timeoutMs: 30_000 } });
    const second = await Workspace.create({ root: join(base, "b"), shared, filesystem: {}, bash: { timeoutMs: 30_000 } });

    await first.executeCommand("echo mine > /home/workspace/own.txt && echo ours > /home/shared/common.txt");
    expect((await second.executeCommand("cat /home/shared/common.txt")).stdout).toBe("ours\n");
    expect((await second.executeCommand("cat /home/workspace/own.txt")).exitCode).not.toBe(0);

    const prompt = formatWorkspacePrompt(first);
    expect(prompt).toContain("/home/workspace，只属于当前会话");
    expect(prompt).toContain("/home/shared 是本实例所有会话共用的目录");
    // Command details live in the bash tool description.
    expect(prompt).not.toContain("Git");
    expect(formatBashInstructions(first)).toContain("Git data persists in the workspace");
  });
});
