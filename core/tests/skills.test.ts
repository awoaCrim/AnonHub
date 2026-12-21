import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelMessage } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatAccount } from "../src/accounts.js";
import { Agents } from "../src/agents/index.js";
import { createReadTool } from "../src/agents/tools.js";
import { channelDirectoryName, type ChannelContext } from "../src/channels/index.js";
import { ChannelResources } from "../src/resources/index.js";
import { loadDiskSkills } from "../src/skills/disk.js";
import {
  createSkillsPlugin,
  openSkill,
  readSkillInstead,
  readSkillNames,
  Skills,
  SkillsRead,
  unreadSkillTools,
  type DiskSkill,
  type ModuleSkill,
} from "../src/skills/index.js";

let root: string;
beforeEach(async () => {
  // The real path: a skill's directory is reported with every link followed (macOS keeps temp under a link).
  root = await realpath(await mkdtemp(join(tmpdir(), "yesimbot-skills-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const admin: ModuleSkill = {
  name: "instance-admin",
  description: "查看和管理实例",
  instructions: "# 管理实例\n先读 schema。",
  tools: ["instance_config_write", "instance_tasks"],
};

async function skillDir(name: string, frontmatter: string, files: Record<string, string> = {}) {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), `---\n${frontmatter}\n---\n# ${name}`);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return dir;
}

const readCall = (uri: string): ModelMessage => ({ role: "assistant", content: [{ type: "tool-call", toolCallId: uri, toolName: "read", input: { uri } }] });

describe("skills on disk", () => {
  it("finds a directory's SKILL.md and nested skills, first of a name winning", async () => {
    await skillDir("csv", "name: csv\ndescription: 处理表格");
    await skillDir("nested/deep", "name: deep\ndescription: 深处的技能");
    await skillDir("other/csv", "name: csv\ndescription: 重名");
    const { skills, diagnostics } = await loadDiskSkills([{ path: root }], root);
    expect(skills.map((skill) => skill.name).sort()).toEqual(["csv", "deep"]);
    expect(skills.find((skill) => skill.name === "csv")).toMatchObject({ description: "处理表格", directory: join(root, "csv") });
    expect(diagnostics.some((item) => item.message.includes("collision"))).toBe(true);
  });

  it("skips invalid names, missing descriptions, user-only skills and paths that do not exist", async () => {
    await skillDir("Bad_Name", "name: Bad_Name\ndescription: 名字不对");
    await skillDir("quiet", "name: quiet\ndescription: 只给人用\ndisable-model-invocation: true");
    await skillDir("empty", "name: empty");
    await skillDir("good", "name: good\ndescription: 好的");
    const { skills, diagnostics } = await loadDiskSkills([{ path: join(root, "missing") }, { path: root }], root);
    expect(skills.map((skill) => skill.name)).toEqual(["good"]);
    expect(diagnostics.some((item) => item.message === "skill path does not exist")).toBe(true);
    expect(diagnostics.some((item) => item.message === "description is required")).toBe(true);
  });

  it("resolves relative paths against the instance directory and follows no link out of its root", async () => {
    const outside = await mkdtemp(join(tmpdir(), "yesimbot-skills-outside-"));
    try {
      await mkdir(join(outside, "leak"), { recursive: true });
      await writeFile(join(outside, "leak", "SKILL.md"), "---\nname: leak\ndescription: 外面的\n---\n");
      await mkdir(join(root, "skills"), { recursive: true });
      await symlink(join(outside, "leak"), join(root, "skills", "leak"));
      await skillDir("skills/inside", "name: inside\ndescription: 里面的");
      const { skills } = await loadDiskSkills([{ path: "skills" }], root);
      expect(skills.map((skill) => skill.name)).toEqual(["inside"]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

// Production, 2026-12: skills were the owner's to write on the server and took effect only at a restart; the bot could
// not keep a way of working it had worked out.
describe("skills the bot writes", () => {
  it("writes a new skill into the first directory every conversation has, rewrites one in place, and removes one", async () => {
    await skillDir("scoped/poe2-build", "name: poe2-build\ndescription: BD 推荐");
    const changed = vi.fn();
    const skills = new Skills([{ path: "scoped", conversations: ["guild-onebot-1-bot-2"] }, { path: "skills" }], root, changed);
    await skills.start();

    const written = await skills.write({ name: "daily-brief", description: "早报怎么做", content: "---\nname: other\n---\n# 早报\n先查天气。" });
    expect(written).toEqual({ file: join(root, "skills", "daily-brief", "SKILL.md"), replaced: false });
    expect(await readFile(written.file, "utf8")).toBe("---\nname: daily-brief\ndescription: 早报怎么做\n---\n# 早报\n先查天气。\n");
    expect(skills.list().map((skill) => skill.name)).toEqual(["poe2-build", "daily-brief"]);

    const rewritten = await skills.write({ name: "poe2-build", description: "BD 推荐与核对", content: "新做法" });
    expect(rewritten).toEqual({ file: join(root, "scoped", "poe2-build", "SKILL.md"), replaced: true });
    expect(skills.list().find((skill) => skill.name === "poe2-build")).toMatchObject({ description: "BD 推荐与核对", conversations: ["guild-onebot-1-bot-2"] });

    await skills.remove("daily-brief");
    await expect(stat(join(root, "skills", "daily-brief"))).rejects.toThrow();
    expect(skills.list().map((skill) => skill.name)).toEqual(["poe2-build"]);
    expect(changed).toHaveBeenCalledTimes(4);
  });

  it("refuses a name or description no skill can have, an unknown skill, and a setup with no directory to write to", async () => {
    const skills = new Skills([{ path: "skills" }], root);
    await skills.start();
    await expect(skills.write({ name: "Daily Brief", description: "早报", content: "x" })).rejects.toMatchObject({
      code: "skill_invalid",
      detail: "name must be lowercase a-z, 0-9 and single hyphens",
    });
    await expect(skills.write({ name: "brief", description: " ", content: "" })).rejects.toMatchObject({
      detail: "description is required; content is required",
    });
    await expect(skills.remove("missing")).rejects.toMatchObject({ code: "skill_unknown" });
    const scopedOnly = new Skills([{ path: "scoped", conversations: ["c"] }], root);
    await scopedOnly.start();
    await expect(scopedOnly.write({ name: "brief", description: "早报", content: "x" })).rejects.toMatchObject({ code: "skill_not_writable" });
  });
});

describe("skills limited to some conversations", () => {
  it("offers a skill under a limited path only in the conversations picked for it", async () => {
    await skillDir("open/csv", "name: csv\ndescription: 处理表格");
    await skillDir("game/build", "name: build\ndescription: 配一套 BD");
    const here: ChannelContext = { type: "guild", platform: "onebot", channelId: "1001", guildId: "1001", selfId: "2002" };
    const elsewhere: ChannelContext = { ...here, channelId: "1002", guildId: "1002" };
    const { skills } = await loadDiskSkills([{ path: "open" }, { path: "game", conversations: [channelDirectoryName(here)] }], root);
    expect(skills.find((skill) => skill.name === "build")?.conversations).toEqual([channelDirectoryName(here)]);
    expect(skills.find((skill) => skill.name === "csv")?.conversations).toBeUndefined();
    const agents = new Agents({}, () => skills);
    const bot = { platform: "onebot", selfId: "2002" } as unknown as ChatAccount;
    expect((await agents.setup(here, bot)).skills.map((skill) => skill.name).sort()).toEqual(["build", "csv"]);
    expect((await agents.setup(elsewhere, bot)).skills.map((skill) => skill.name)).toEqual(["csv"]);
  });
});

describe("reading a skill", () => {
  it("gives a module skill's instructions as SKILL.md and nothing else of it", async () => {
    const opened = await openSkill([admin], "skill://instance-admin/SKILL.md");
    expect(new TextDecoder().decode(opened.bytes)).toBe(admin.instructions);
    await expect(openSkill([admin], "skill://instance-admin/references/x.md")).rejects.toMatchObject({ code: "resource_not_found" });
    await expect(openSkill([admin], "skill://nobody/SKILL.md")).rejects.toMatchObject({ code: "resource_not_found" });
  });

  it("reads a disk skill's files inside its directory only", async () => {
    const directory = await skillDir("csv", "name: csv\ndescription: 处理表格", { "references/columns.md": "列说明" });
    await writeFile(join(root, "secret.txt"), "不该读到");
    const skill: DiskSkill = { name: "csv", description: "处理表格", file: join(directory, "SKILL.md"), directory };
    expect(new TextDecoder().decode((await openSkill([skill], "skill://csv/references/columns.md")).bytes)).toBe("列说明");
    expect(new TextDecoder().decode((await openSkill([skill], "skill://csv/SKILL.md")).bytes)).toContain("# csv");
    await expect(openSkill([skill], "skill://csv/../secret.txt")).rejects.toMatchObject({ code: "resource_uri_invalid" });
    await expect(openSkill([skill], "skill://csv/references")).rejects.toMatchObject({ code: "resource_not_found" });
  });

  it("is what read returns for skill:// in a conversation that has the skill", async () => {
    const resources = new ChannelResources(root);
    const execute = (tool: ReturnType<typeof createReadTool>, uri: string) => tool.execute({ uri }, { toolCallId: "c", messages: [] } as never);
    const withSkill = createReadTool(resources, false, undefined, {}, [admin]);
    expect(withSkill.description).toContain("skill://<技能名>/SKILL.md");
    await expect(execute(withSkill, "skill://instance-admin/SKILL.md")).resolves.toMatchObject({ text: admin.instructions });
    const without = createReadTool(resources, false);
    expect(without.description).not.toContain("skill://");
    await expect(execute(without, "skill://instance-admin/SKILL.md")).resolves.toMatchObject({ error: "resource_not_found" });
  });
});

describe("a skill in the conversation", () => {
  it("is listed by name and description, and the catalog is absent without skills", async () => {
    const prompt = await createSkillsPlugin([admin]).appendSystemPrompt!({} as never);
    expect(prompt).toContain("- instance-admin：查看和管理实例");
    expect(prompt).toContain("skill://<技能名>/SKILL.md");
    expect(await createSkillsPlugin([]).appendSystemPrompt!({} as never)).toBeUndefined();
  });

  it("turns a call to one of its tools, made before reading it, into the read of the skill", () => {
    expect(readSkillInstead([admin], "instance_config_write")).toEqual({ toolName: "read", input: JSON.stringify({ uri: "skill://instance-admin/SKILL.md" }) });
    expect(readSkillInstead([admin], "no_such_tool")).toBeUndefined();
  });

  it("keeps its tools out of a request until the model has read its SKILL.md", () => {
    const shared: ModuleSkill = { name: "work", description: "后台工作", instructions: "#", tools: ["instance_tasks"] };
    expect([...unreadSkillTools([admin, shared], new Set())].sort()).toEqual(["instance_config_write", "instance_tasks"]);
    // Another file of the skill is not its instructions, nor is a mention of the address.
    expect(readSkillNames([readCall("skill://instance-admin/notes.md"), { role: "user", content: "skill://work/SKILL.md" }])).toEqual(new Set());
    expect(readSkillNames([readCall("skill://instance-admin/SKILL.md")])).toEqual(new Set(["instance-admin"]));
    expect(unreadSkillTools([admin], new Set(["instance-admin"]))).toEqual(new Set());
    // A tool two skills bring comes with either.
    expect(unreadSkillTools([admin, shared], new Set(["work"]))).toEqual(new Set(["instance_config_write"]));
  });

  it("keeps a read skill for the rest of its session, after a summary has replaced the read, and forgets it in the next", () => {
    let session = "s1";
    const read = new SkillsRead(() => session);
    expect(read.see([readCall("skill://instance-admin/SKILL.md")])).toEqual(new Set(["instance-admin"]));
    expect(read.see([{ role: "user", content: "summary" }])).toEqual(new Set(["instance-admin"]));
    session = "s2";
    expect(read.see([{ role: "user", content: "summary" }])).toEqual(new Set());
  });
});
