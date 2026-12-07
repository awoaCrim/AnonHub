import { z } from "zod/v4";

/**
 * What a command is for, in the user's words: the console lists a task's commands by it, as Claude Code's Bash tool
 * asks for its `description`. Optional like there: a call that leaves it out still runs and is listed by its command.
 */
export const COMMAND_DESCRIPTION = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .optional()
  .describe("这条命令要做什么，一句中文，5 到 20 字，写目的而不是复述命令，例如「查看探测脚本的输出」「安装项目依赖」");
