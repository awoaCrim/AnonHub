import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

import { isOwnerChat } from "@yesimbot/contracts/platforms";
import { withPathLock, writeFileAtomic } from "@yesimbot/foundation";
import { z } from "zod/v4";

import type { ChannelContext } from "../channels/index.js";
import type { SkillfulPlugin } from "../skills/index.js";
import type { ChannelPlugin, ChannelPluginSetupContext } from "./index.js";

/** What the rules stand under, first in every bot's prompt. */
export const RULES_HEADING = "规矩（主人定的，必须遵守；经验、约定或委派说明与之冲突时以规矩为准）：";

/** The 子 bots whose own rules the main bot keeps, beside the instance's. */
export interface RuleBots {
  names(): Promise<string[]>;
  write(name: string, rules: string): Promise<void>;
}

/** The rules as they open a prompt: the instance's, then the bot's own; nothing when there are none. */
export function rulesBlock(...parts: readonly (string | undefined)[]): string {
  const text = parts
    .map((part) => part?.trim() ?? "")
    .filter(Boolean)
    .join("\n\n");
  return text ? `${RULES_HEADING}\n${text}\n` : "";
}

/** Whether a prompt pinned for the prompt cache opens with the rules as they are now. */
export function carriesRules(prompt: string, block: string): boolean {
  return block ? prompt.startsWith(block) : !prompt.startsWith(RULES_HEADING);
}

/**
 * The instance's rules (RULES.md): what every bot must do or never do, set by the account holder (user, 2026-12-20).
 * Unlike a bot's conventions and lessons no bot rewrites them on its own: the account holder edits them in the console,
 * or has the main bot write them in their own chat, where alone it is offered the tool. They open every conversation's
 * prompt and every background run's, which picks up a change at its next run.
 */
export class Rules implements ChannelPlugin {
  readonly id = "core.rules";
  private readonly listeners = new Set<() => void>();
  private release?: () => void;
  constructor(
    private readonly path: string,
    private readonly use: (plugin: ChannelPlugin) => () => void,
    private readonly bots: RuleBots,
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
  /** The whole file; every conversation builds its prompt anew. */
  async write(text: string): Promise<void> {
    await this.save(text);
    this.apply();
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  async setup(scope: ChannelContext, _bot: unknown, runtime?: ChannelPluginSetupContext): Promise<SkillfulPlugin | null> {
    const text = await this.read();
    const owner = isOwnerChat(scope.platform, scope.type) && (!runtime?.executionRole || runtime.executionRole === "main");
    if (!text && !owner) return null;
    // Re-registering retires the running turn's replies, so a rewrite applies when the turn ends.
    let rewritten = false;
    return {
      name: "RULES.md",
      ...(text ? { appendSystemPrompt: () => `# ${RULES_HEADING}\n\n${text}` } : {}),
      tools: () =>
        owner
          ? [
              {
                name: "update_rules",
                executionKind: "communication",
                description:
                  "整份重写规矩：所有 bot 都必须遵守、bot 自己不能改的规定，只照主人的话写，保留仍然适用的。不写 bot 是整个实例的规矩，写了是那个子 bot 自己的。做法、分工这类约定写在 AGENTS.md，不写在这里。",
                inputSchema: z.strictObject({
                  bot: z.string().optional().describe("子 bot 的名字；不写是整个实例的规矩"),
                  text: z.string().describe("完整的新规矩（Markdown），空字符串清空"),
                }),
                execute: async ({ bot, text }: { bot?: string; text: string }) => {
                  if (bot) {
                    if (!(await this.bots.names()).includes(bot)) return { ok: false, error: "task_agent_unknown" };
                    await this.bots.write(bot, text);
                    return { ok: true };
                  }
                  await this.save(text);
                  rewritten = true;
                  return { ok: true };
                },
              },
            ]
          : [],
      onTurnFinish: () => {
        if (!rewritten) return;
        rewritten = false;
        this.apply();
      },
    };
  }
  private async save(text: string) {
    await withPathLock(`${this.path}#rules`, async () => {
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
