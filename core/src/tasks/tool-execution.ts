import type { AgentPlugin, AgentTool } from "@yesimbot/agent-runtime";
import type { ToolCapabilityScope } from "@yesimbot/contracts";
import { isComputerTool } from "@yesimbot/contracts/tools";

import { capabilityBoundary } from "../tools/capabilities.js";
import { TASK_ERRORS, taskError } from "./errors.js";

/** Explicit built-in descriptors. Undeclared extension tools are kept out of every agent by `capabilityBoundary`. */
const BUILTIN: Record<string, ToolExecutionKind> = {
  send_message: "communication",
  finish: "communication",
  reply_owner: "communication",
  task_create: "communication",
  task_status: "communication",
  task_control: "communication",
  read: "read",
  ctx_search: "read",
  ctx_expand: "read",
  search_web: "read",
  search_images: "read",
  read_webpage: "read",
  gmail: "read",
  google_calendar: "read",
  google_drive: "read",
  list_conversations: "read",
  read_conversation: "read",
  read_file: "read",
  list_files: "read",
  bash: "content",
  write_file: "content",
  edit_file: "content",
};

const DELEGATION_SUMMARY = "\n\n后台 bot 在本会话能用的工具（已按本平台和本会话过滤；电脑工具要给 bot 配了电脑才有）：";

export type ToolExecutionKind = "communication" | "read" | "computer" | "content" | "service";

/** The main conversation, work handed to a bot, or a silent schedule's run. */
export type ExecutionRole = "main" | "task" | "schedule";

/** What the execution boundary reads of a tool; a declaration alone is enough. */
export type ExecutionSubject = Pick<AgentTool, "name" | "capability" | "executionKind">;

export function executionKind(tool: ExecutionSubject): ToolExecutionKind {
  if (isComputerTool(tool.name)) return "computer";
  return tool.capability?.executionKind ?? tool.executionKind ?? BUILTIN[tool.name] ?? "service";
}

/**
 * Like Muse:
 * the main agent may use every tool it is granted, the computer and browser included, and hands long or multi-step
 * work to a background task by its own judgement. Workers never talk to users or spawn work.
 *
 * A worker gets every tool but those that talk, and those a declaration's `workers` keeps from it. Which of them a
 * 子 bot uses is its own tool list; the computer tools come with the computer it was given.
 */
export function executionAllowed(tool: ExecutionSubject, role: ExecutionRole): boolean {
  if (role === "main") return true;
  if (executionKind(tool) === "communication") return false;
  return tool.capability?.workers?.includes(role) ?? true;
}

/** Gates the final catalog and executable closures, including tools added by extension hooks. */
export function executionBoundary(role: ExecutionRole, terminalNames: readonly string[] = []): AgentPlugin {
  const toolsByName = new Map<string, AgentTool>();
  const allowed = (tool: AgentTool) => terminalNames.includes(tool.name) || executionAllowed(tool, role);
  return {
    name: `core.execution.${role}`,
    enforce: "post",
    filterTools: (tools) =>
      tools
        .filter((tool) => {
          toolsByName.set(tool.name, tool);
          return allowed(tool);
        })
        .map((tool) =>
          typeof tool.execute !== "function"
            ? tool
            : {
                ...tool,
                execute(input, context) {
                  if (!allowed(tool)) throw taskError(TASK_ERRORS.task_tool_denied, { detail: tool.name });
                  return tool.execute(input, context);
                },
              },
        ),
    beforeToolCall: (call) => {
      const tool = toolsByName.get(call.toolName);
      return tool && allowed(tool) ? { type: "allow" } : { type: "block", reason: "后台任务不能用这个工具，它留在主对话里。", retry: false };
    },
  };
}

/** Host-owned gate; plugins cannot append another filter after it. */
export function runtimeToolBoundary(
  scope: ToolCapabilityScope,
  role: ExecutionRole,
  terminalNames: readonly string[] = [],
  writes = true,
): Pick<AgentPlugin, "filterTools" | "beforeToolCall"> {
  const capability = capabilityBoundary(scope, writes);
  const execution = executionBoundary(role, terminalNames);
  return {
    filterTools: async (tools, context) => {
      const admitted = (await capability.filterTools!(tools, context)) ?? [];
      return execution.filterTools!(role === "main" ? describeDelegation(admitted) : admitted, context);
    },
    beforeToolCall: async (call, context) => {
      const decision = await capability.beforeToolCall!(call, context);
      return decision?.type === "block" ? decision : execution.beforeToolCall!(call, context);
    },
  };
}

/** Describe only admitted tools; a hidden main-agent tool can still belong to a worker. */
function describeDelegation(tools: readonly AgentTool[]): AgentTool[] {
  const names = [...new Set(tools.filter((tool) => executionAllowed(tool, "task")).map((tool) => tool.name))].sort();
  const summary = names.length ? names.join(", ") : "无";
  return tools.map((tool) =>
    tool.name === "task_create" ? { ...tool, description: (tool.description ?? "").split(DELEGATION_SUMMARY)[0] + DELEGATION_SUMMARY + summary } : tool,
  );
}
