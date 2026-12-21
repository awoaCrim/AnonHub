import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

import { withPathLock, writeFileAtomic } from "@yesimbot/foundation";
import { z } from "zod/v4";

import type { ChannelContext } from "../channels/index.js";
import type { SkillfulPlugin } from "../skills/index.js";
import type { ChannelPlugin, ChannelPluginSetupContext } from "./index.js";

/** The heading of the section its background work keeps; the rest of the file is the conventions. */
export const LESSONS_HEADING = "## 经验";

const INSTRUCTIONS_SKILL = {
  name: "instructions",
  description: "改你的做事约定（AGENTS.md）：主人定了或改了做法、分工时读它。",
  instructions: "# 改做事约定\n\n用 update_instructions 整份重写，保留仍然适用的部分。",
  tools: ["update_instructions"],
};

/**
 * A bot's AGENTS.md: how it works (user, 2026-12-02; the file's role follows Muse). Its conventions are kept by the bot
 * and the account holder; its 经验 section, last in the file, is what its background work learned, rewritten by its
 * tasks (user, 2026-12-04: one file instead of a MEMORY.md beside it). Every 普通 bot has one in its character's
 * folder; the main bot's is in every conversation's prompt. Background tasks have their own brief. A change by the bot
 * or the account holder reaches a conversation with its next message; lessons wait for the next new runtime.
 */
export class Instructions implements ChannelPlugin {
  readonly id = "core";
  private readonly listeners = new Set<() => void>();
  private release?: () => void;
  /** `use` registers the plugin; registering it again makes every conversation build its prompt anew. */
  constructor(
    private readonly files: {
      /** AGENTS.md of a character, or of the main bot. */
      path(character?: string): string;
    },
    private readonly use: (plugin: ChannelPlugin) => () => void,
  ) {
    this.release = use(this);
  }
  async read(character?: string): Promise<string> {
    try {
      return (await readFile(this.files.path(character), "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }
  /** The whole file, as the account holder edits it. */
  async write(text: string, character?: string): Promise<void> {
    const path = this.files.path(character);
    await this.change(path, () => text);
    // Another bot's file is in no conversation's prompt: nothing to build anew.
    if (path === this.files.path()) this.apply();
  }
  /** Replaces the conventions, keeping the 经验 section. */
  async writeConventions(text: string, character?: string): Promise<void> {
    const path = this.files.path(character);
    await this.change(path, (current) => joinInstructions(text, splitInstructions(current).lessons));
    if (path === this.files.path()) this.apply();
  }
  async lessons(character?: string): Promise<string> {
    return splitInstructions(await this.read(character)).lessons;
  }
  /**
   * Replaces the 经验 section with `text`, keeping the conventions. When another task rewrote the section after this one
   * read `seen`, both are kept: the next task reads the two and rewrites them as one. Without `seen` the text simply
   * replaces it. No conversation is rebuilt for it: that would cut short a turn running there.
   */
  async writeLessons(text: string, character?: string, seen?: string): Promise<void> {
    await this.change(this.files.path(character), (current) => {
      const { conventions, lessons } = splitInstructions(current);
      return joinInstructions(conventions, seen === undefined || lessons === seen ? text : `${lessons}\n\n${text.trim()}`);
    });
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  async setup(_scope: ChannelContext, _bot: unknown, runtime?: ChannelPluginSetupContext): Promise<SkillfulPlugin | null> {
    if (runtime?.executionRole && runtime.executionRole !== "main") return null;
    // Re-registering retires the running turn's replies, so the bot's own rewrite applies when its turn ends.
    let rewritten = false;
    const path = this.files.path();
    const text = await this.read();
    const prompt = text && `# 做事约定和经验（AGENTS.md）\n\n${text}`;
    return {
      name: "AGENTS.md",
      ...(prompt ? { appendSystemPrompt: () => prompt } : {}),
      // Rewriting the conventions is occasional: the tool waits in a skill, out of every other request.
      skills: [INSTRUCTIONS_SKILL],
      tools: () => [
        {
          name: "update_instructions",
          executionKind: "communication",
          description:
            "整份重写你的 AGENTS.md 里的做事约定（怎么分工、哪类事怎么做、哪些不做），所有会话共用，从下一条消息起生效。只写主人定下或改了的做法，带上原话的范围和例外，不把自己的推测或一次性的安排写成约定；主人没说要改的部分原样保留。「经验」一节由后台任务维护，原样保留，不用写进来。关于人和事的了解用 remember，人设用 update_role_card，不写在这里。",
          inputSchema: z.strictObject({ text: z.string().describe("完整的新约定（Markdown），不含「经验」一节") }),
          execute: async ({ text }: { text: string }) => {
            await this.change(path, (current) => joinInstructions(text, splitInstructions(current).lessons));
            rewritten = true;
            return { ok: true };
          },
        },
      ],
      onTurnFinish: () => {
        if (!rewritten) return;
        rewritten = false;
        this.apply();
      },
    };
  }
  /** Rewrites the file from what it holds now, under its lock. */
  private async change(path: string, next: (current: string) => string) {
    await withPathLock(`${path}#instructions`, async () => {
      const current = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      const text = next(current).trim();
      await mkdir(dirname(path), { recursive: true });
      await writeFileAtomic(path, text ? `${text}\n` : "");
    });
    for (const listener of this.listeners) listener();
  }
  private apply() {
    this.release?.();
    this.release = this.use(this);
  }
}

/** The two parts of an AGENTS.md: everything before its 经验 section, and that section to the end. */
export function splitInstructions(text: string): { conventions: string; lessons: string } {
  const match = /^## 经验[ \t]*$/m.exec(text);
  if (!match) return { conventions: text.trim(), lessons: "" };
  return { conventions: text.slice(0, match.index).trim(), lessons: text.slice(match.index + match[0].length).trim() };
}

export function joinInstructions(conventions: string, lessons: string): string {
  return [conventions.trim(), lessons.trim() && `${LESSONS_HEADING}\n\n${lessons.trim()}`].filter(Boolean).join("\n\n");
}
