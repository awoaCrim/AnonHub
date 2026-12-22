import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import type { AgentPlugin } from "@yesimbot/agent-runtime";
import { AppError, logger, resolveInside, writeFileAtomic } from "@yesimbot/foundation";
import type { ModelMessage } from "ai";
import matter from "gray-matter";

import type { ContextPart } from "../agents/context-part.js";
import { RESOURCE_ERRORS, resourceError, resourceErrorCode } from "../resources/errors.js";
import { RESOURCE_MAX_BYTES, type ResourceOpenResult } from "../resources/index.js";
import { loadDiskSkills, skillProblems, type SkillPath } from "./disk.js";
import { SKILL_ERRORS } from "./errors.js";

const log = logger("yesimbot.skills");

const SKILL_URI = /^skill:\/\/([a-z0-9-]+)\/([^?#%]+)$/;

/**
 * Instructions for one kind of work, read only when the work comes up: the system prompt lists each skill's name and
 * description, the model reads `skill://<name>/SKILL.md` with `read` when one fits.
 */
export type Skill = ModuleSkill | DiskSkill;

/** A skill a module returns from its channel plugin's setup, so it exists only where the module offers it. */
export interface ModuleSkill {
  /** Lowercase letters, digits and hyphens. */
  readonly name: string;
  /** What it is for and when to read it: the model picks a skill by this line alone. */
  readonly description: string;
  /** SKILL.md, or what makes it when the skill is read (for text that has to be fetched). */
  readonly instructions: string | (() => Promise<string>);
  /** Tools that come with the skill: the conversation's model sees them only after reading the skill. */
  readonly tools?: readonly string[];
}

/** A skill the operator keeps on disk (`skillPaths`): its SKILL.md, and the directory its other files resolve in. */
export interface DiskSkill {
  readonly name: string;
  readonly description: string;
  readonly file: string;
  readonly directory: string;
  /** The conversations (storage keys) it is offered in; absent, every conversation. */
  readonly conversations?: readonly string[];
}

/** A channel plugin that brings skills and parts of the request along with its tools and prompt. */
export interface SkillfulPlugin extends AgentPlugin {
  readonly skills?: readonly ModuleSkill[];
  readonly context?: readonly ContextPart[];
}

/**
 * The operator's skills on disk (`skillPaths`), loaded when Core starts and again after the bot writes or removes one;
 * `changed` then lets every conversation take the new list once its runtime is replaced.
 */
export class Skills {
  private loaded: readonly DiskSkill[] = [];

  public constructor(
    private paths: readonly SkillPath[],
    private readonly baseDir: string,
    private readonly changed: () => void = () => {},
  ) {}

  public async start(): Promise<void> {
    await this.load();
  }

  public async reconfigure(paths: readonly SkillPath[]): Promise<void> {
    this.paths = paths;
    await this.load();
  }

  public list(): readonly DiskSkill[] {
    return this.loaded;
  }

  /**
   * Writes a skill: over the file of the skill of that name already on disk (keeping where it is offered), or as
   * `<name>/SKILL.md` in the first configured directory offered in every conversation. `content` is the body; a
   * frontmatter it carries is replaced by `name` and `description`.
   */
  public async write(skill: { readonly name: string; readonly description: string; readonly content: string }): Promise<{ file: string; replaced: boolean }> {
    const description = skill.description.trim();
    const problems = skillProblems(skill.name, description);
    const body = matter(skill.content).content.trim();
    if (!body) problems.push("content is required");
    if (problems.length) throw new AppError(SKILL_ERRORS.skill_invalid, { effect: "none", detail: problems.join("; ") });
    const existing = this.loaded.find((candidate) => candidate.name === skill.name);
    const file = existing?.file ?? join(await this.writableRoot(), skill.name, "SKILL.md");
    await mkdir(dirname(file), { recursive: true });
    await writeFileAtomic(file, matter.stringify(`${body}\n`, { name: skill.name, description }));
    const diagnostics = await this.load();
    if (!this.loaded.some((candidate) => candidate.file === file))
      throw new AppError(SKILL_ERRORS.skill_invalid, {
        effect: "none",
        detail:
          diagnostics
            .filter((diagnostic) => diagnostic.path === file)
            .map((diagnostic) => diagnostic.message)
            .join("; ") || "not loaded",
      });
    return { file, replaced: !!existing };
  }

  /** Removes a skill from disk: its directory when it is a `SKILL.md`, otherwise its file. */
  public async remove(name: string): Promise<void> {
    const existing = this.loaded.find((candidate) => candidate.name === name);
    if (!existing) throw new AppError(SKILL_ERRORS.skill_unknown, { effect: "none", detail: name });
    await rm(basename(existing.file) === "SKILL.md" ? existing.directory : existing.file, { recursive: true, force: true });
    await this.load();
  }

  private async load() {
    const { skills, diagnostics } = await loadDiskSkills(this.paths, this.baseDir);
    for (const diagnostic of diagnostics) log.warn("skills.diagnostic", { message: diagnostic.message, path: diagnostic.path });
    for (const skill of skills) log.info("skills.loaded", { name: skill.name, path: skill.file });
    this.loaded = skills;
    this.changed();
    return diagnostics;
  }

  /** The first configured directory offered in every conversation, made when it does not exist yet. */
  private async writableRoot(): Promise<string> {
    for (const entry of this.paths) {
      if (entry.conversations?.length || entry.path.trim().endsWith(".md")) continue;
      const path = isAbsolute(entry.path.trim()) ? entry.path.trim() : resolve(this.baseDir, entry.path.trim());
      const stats = await stat(path).catch(() => undefined);
      if (stats && !stats.isDirectory()) continue;
      await mkdir(path, { recursive: true });
      return path;
    }
    throw new AppError(SKILL_ERRORS.skill_not_writable, { effect: "none" });
  }
}

/** One list per conversation: the first skill of a name wins, a later one is dropped and logged. */
export function mergeSkills(skills: readonly Skill[]): Skill[] {
  const merged = new Map<string, Skill>();
  for (const skill of skills) {
    if (merged.has(skill.name)) log.warn("skills.duplicate", { name: skill.name });
    else merged.set(skill.name, skill);
  }
  return [...merged.values()];
}

/** The catalog in the system prompt; nothing when the conversation has no skills. */
export function createSkillsPlugin(skills: readonly Skill[]): AgentPlugin {
  return {
    name: "core.skills",
    appendSystemPrompt: () =>
      skills.length
        ? [
            "## 技能",
            "技能是做某类事的完整说明。要做的事和下面某个技能对得上时，先用 read 读 skill://<技能名>/SKILL.md，再照着做；有的技能带专用工具，读过说明后才会出现。",
            ...skills.map((skill) => `- ${skill.name}：${skill.description}`),
          ].join("\n")
        : undefined,
  };
}

/** The skills whose SKILL.md the model read in these messages. */
export function readSkillNames(messages: readonly ModelMessage[]): Set<string> {
  const read = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    for (const part of message.content) {
      if (part.type !== "tool-call" || part.toolName !== "read") continue;
      const uri = (part.input as { uri?: unknown } | undefined)?.uri;
      const match = typeof uri === "string" ? SKILL_URI.exec(uri) : null;
      if (match?.[2] === "SKILL.md") read.add(match[1]!);
    }
  }
  return read;
}

/**
 * The skills read in a session. Their tools stay until the session ends, even once a summary has replaced the read:
 * the tool list leads every request, and each change to it costs the provider cache of the whole prefix.
 */
export class SkillsRead {
  private session = "";
  private names = new Set<string>();

  public constructor(private readonly currentSession: () => string) {}

  /** Adds what these messages read; returns every skill read in the current session. */
  public see(messages: readonly ModelMessage[]): ReadonlySet<string> {
    const session = this.currentSession();
    if (session !== this.session) {
      this.session = session;
      this.names = new Set();
    }
    for (const name of readSkillNames(messages)) this.names.add(name);
    return this.names;
  }
}

/** The tools a request leaves out: those of skills not read yet. */
export function unreadSkillTools(skills: readonly Skill[], read: ReadonlySet<string>): Set<string> {
  const kept = new Set(skills.flatMap((skill) => ("tools" in skill && read.has(skill.name) ? (skill.tools ?? []) : [])));
  return new Set(skills.flatMap((skill) => ("tools" in skill && !read.has(skill.name) ? (skill.tools ?? []) : [])).filter((name) => !kept.has(name)));
}

/**
 * A call to a tool of a skill not yet read becomes the read of that skill: the model gets the instructions now and the
 * tool from its next step.
 */
export function readSkillInstead(skills: readonly Skill[], toolName: string): { toolName: string; input: string } | undefined {
  const skill = skills.find((candidate) => "tools" in candidate && candidate.tools?.includes(toolName));
  return skill ? { toolName: "read", input: JSON.stringify({ uri: `skill://${skill.name}/SKILL.md` }) } : undefined;
}

export function isSkillUri(uri: string): boolean {
  return uri.startsWith("skill://");
}

/** `skill://<name>/SKILL.md`, or another file of a skill on disk; anything else is not found. */
export async function openSkill(skills: readonly Skill[], uri: string): Promise<ResourceOpenResult> {
  const match = SKILL_URI.exec(uri);
  if (!match || match[2]!.split("/").some((segment) => segment === "" || segment === "." || segment === ".."))
    throw resourceError(RESOURCE_ERRORS.resource_uri_invalid);
  const [, name, path] = match as unknown as [string, string, string];
  const skill = skills.find((candidate) => candidate.name === name);
  if (!skill) throw resourceError(RESOURCE_ERRORS.resource_not_found);
  if ("instructions" in skill) {
    if (path !== "SKILL.md") throw resourceError(RESOURCE_ERRORS.resource_not_found);
    const text = typeof skill.instructions === "string" ? skill.instructions : await skill.instructions();
    return { bytes: new TextEncoder().encode(text), mediaType: "text/markdown", filename: "SKILL.md" };
  }
  let file: string;
  try {
    file = path === "SKILL.md" ? skill.file : await resolveInside(skill.directory, path, { links: "within" });
    const size = (await stat(file)).size;
    if (size > RESOURCE_MAX_BYTES) throw resourceError(RESOURCE_ERRORS.resource_too_large);
    return { bytes: new Uint8Array(await readFile(file)), filename: basename(file) };
  } catch (cause) {
    if (resourceErrorCode(cause)) throw cause;
    throw resourceError(RESOURCE_ERRORS.resource_not_found, { cause });
  }
}
