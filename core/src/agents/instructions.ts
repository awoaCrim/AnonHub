import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { AgentPlugin } from "@yesimbot/agent-runtime";
import { withPathLock, writeFileAtomic } from "@yesimbot/foundation";
import { z } from "zod/v4";

import type { ChannelContext } from "../channels/index.js";
import type { ChannelPlugin, ChannelPluginSetupContext } from "./index.js";

/** How long the main bot's AGENTS.md may be: it is in every conversation's prompt. */
export const INSTRUCTIONS_MAX = 8000;

/**
 * The main bot's AGENTS.md: how it works, kept by the bot and the account holder alike (user, 2026-12-02; the file's
 * role follows Muse). Every conversation's prompt carries it; background tasks have their own brief. A change reaches a
 * conversation with its next message.
 */
export class Instructions implements ChannelPlugin {
  readonly id = "core";
  private readonly listeners = new Set<() => void>();
  private release?: () => void;
  /** `use` registers the plugin; registering it again makes every conversation build its prompt anew. */
  constructor(
    private readonly path: string,
    private readonly use: (plugin: ChannelPlugin) => () => void,
  ) {
    this.release = use(this);
  }
  async read(): Promise<string> {
    try {
      return (await readFile(this.path, "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }
  async write(text: string): Promise<void> {
    await this.store(text);
    this.apply();
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  async setup(_scope: ChannelContext, _bot: unknown, runtime?: ChannelPluginSetupContext): Promise<AgentPlugin | null> {
    if (runtime?.executionRole && runtime.executionRole !== "main") return null;
    // Re-registering retires the running turn's replies, so the bot's own rewrite applies when its turn ends.
    let rewritten = false;
    const text = await this.read();
    return {
      name: "AGENTS.md",
      ...(text ? { appendSystemPrompt: () => `# 做事约定（AGENTS.md）\n\n${text}` } : {}),
      tools: () => [
        {
          name: "update_instructions",
          executionKind: "communication",
          description:
            "整份重写你的 AGENTS.md：你做事的约定（怎么分工、哪类事怎么做、哪些不做），所有会话共用，从下一条消息起生效。主人定了或改了做法时更新，保留仍然适用的部分。关于人和事的了解用 remember，人设用 update_role_card，不写在这里。",
          inputSchema: z.strictObject({ text: z.string().max(INSTRUCTIONS_MAX).describe("完整的新内容（Markdown）") }),
          execute: async ({ text }: { text: string }) => {
            await this.store(text);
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
  private async store(text: string) {
    await withPathLock(`${this.path}#instructions`, async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFileAtomic(this.path, text.trim() ? `${text.trim()}\n` : "");
    });
    for (const listener of this.listeners) listener();
  }
  private apply() {
    this.release?.();
    this.release = this.use(this);
  }
}
