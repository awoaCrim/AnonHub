import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { resolveInside } from "@yesimbot/foundation";
import matter from "gray-matter";

import type { DiskSkill } from "./index.js";

const MAX_NAME_LENGTH = 64;
const MAX_DESCRIPTION_LENGTH = 1024;

/** A configured skill file or directory, and the conversations its skills are limited to (none: every conversation). */
export interface SkillPath {
  readonly path: string;
  readonly conversations?: readonly string[];
}

export interface SkillDiagnostic {
  readonly message: string;
  readonly path?: string;
}

/**
 * The skills under the configured paths (relative to the instance directory): a directory holding `SKILL.md` is one
 * skill, any other directory is searched below; a Markdown file is a skill on its own. The first of a name wins.
 * Nothing outside a configured root is followed, and a skill only the user may invoke is skipped.
 */
export async function loadDiskSkills(paths: readonly SkillPath[], baseDir: string): Promise<{ skills: DiskSkill[]; diagnostics: SkillDiagnostic[] }> {
  const skills = new Map<string, DiskSkill>();
  const files = new Set<string>();
  const diagnostics: SkillDiagnostic[] = [];
  const add = (found: readonly DiskSkill[]) => {
    for (const skill of found) {
      if (files.has(skill.file)) continue;
      const existing = skills.get(skill.name);
      if (existing) diagnostics.push({ message: `name "${skill.name}" collision; kept ${existing.file}`, path: skill.file });
      else {
        skills.set(skill.name, skill);
        files.add(skill.file);
      }
    }
  };

  for (const entry of paths) {
    const raw = entry.path.trim();
    const path = isAbsolute(raw) ? raw : resolve(baseDir, raw);
    // A path limited to some conversations limits every skill found under it.
    const scoped = (found: readonly DiskSkill[]) =>
      entry.conversations?.length ? found.map((skill) => ({ ...skill, conversations: entry.conversations })) : found;
    try {
      const stats = await stat(path);
      if (stats.isDirectory()) add(scoped(await fromDirectory(path, true, await realPath(path), new Set(), diagnostics)));
      else if (stats.isFile() && path.endsWith(".md")) {
        const skill = await fromFile(path, await realPath(dirname(path)), diagnostics);
        if (skill) add(scoped([skill]));
      } else diagnostics.push({ message: "skill path is not a markdown file", path });
    } catch (error) {
      const message = error instanceof Error ? error.message : "failed to read skill path";
      diagnostics.push({ message: message.includes("ENOENT") ? "skill path does not exist" : message, path });
    }
  }
  return { skills: [...skills.values()], diagnostics };
}

/** What makes a name and description unusable for a skill; empty when both are fine. */
export function skillProblems(name: string, description: string): string[] {
  return [
    ...(!description
      ? ["description is required"]
      : description.length > MAX_DESCRIPTION_LENGTH
        ? [`description exceeds ${MAX_DESCRIPTION_LENGTH} characters`]
        : []),
    ...(name.length > MAX_NAME_LENGTH ? [`name exceeds ${MAX_NAME_LENGTH} characters`] : []),
    ...(!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) ? ["name must be lowercase a-z, 0-9 and single hyphens"] : []),
  ];
}

async function fromDirectory(dir: string, rootFiles: boolean, root: string, visited: Set<string>, diagnostics: SkillDiagnostic[]): Promise<DiskSkill[]> {
  let real: string;
  try {
    real = await realPath(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      diagnostics.push({ message: error instanceof Error ? error.message : "failed to resolve skill directory", path: dir });
    return [];
  }
  if (!contained(root, real) || visited.has(real)) return [];
  visited.add(real);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    diagnostics.push({ message: error instanceof Error ? error.message : "failed to read skill directory", path: dir });
    return [];
  }
  if (entries.some((entry) => entry.name === "SKILL.md")) {
    const skill = await fromFile(join(dir, "SKILL.md"), root, diagnostics);
    return skill ? [skill] : [];
  }
  const skills: DiskSkill[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    let stats;
    try {
      stats = await stat(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        diagnostics.push({ message: error instanceof Error ? error.message : "failed to read skill entry", path: full });
      continue;
    }
    if (stats.isDirectory()) skills.push(...(await fromDirectory(full, false, root, visited, diagnostics)));
    else if (stats.isFile() && rootFiles && entry.name.endsWith(".md")) {
      const skill = await fromFile(full, root, diagnostics);
      if (skill) skills.push(skill);
    }
  }
  return skills;
}

async function fromFile(path: string, root: string, diagnostics: SkillDiagnostic[]): Promise<DiskSkill | undefined> {
  try {
    const file = await realPath(path);
    if (!contained(root, file)) {
      diagnostics.push({ message: "skill path escapes its configured root", path });
      return undefined;
    }
    const frontmatter = matter(await readFile(file, "utf-8")).data as Record<string, unknown>;
    if (frontmatter["disable-model-invocation"] === true) return undefined;
    const directory = dirname(file);
    const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
    const name = typeof frontmatter.name === "string" && frontmatter.name ? frontmatter.name : basename(directory);
    // A name that differs from its directory is only reported: a Markdown file directly under a root is named by itself.
    if (name !== basename(directory)) diagnostics.push({ message: `name "${name}" does not match parent directory "${basename(directory)}"`, path });
    const problems = skillProblems(name, description);
    for (const message of problems) diagnostics.push({ message, path });
    return problems.length ? undefined : { name, description, file, directory };
  } catch (error) {
    diagnostics.push({ message: error instanceof Error ? error.message : "failed to parse skill file", path });
    return undefined;
  }
}

/** The real path with every link followed. */
function realPath(path: string): Promise<string> {
  const absolute = resolve(path);
  return resolveInside(parse(absolute).root, absolute, { links: "within" });
}

function contained(root: string, candidate: string): boolean {
  const path = relative(resolve(root), resolve(candidate));
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}
