import type { AgentPlugin, AgentTool } from "@yesimbot/agent-runtime";
import { authorizeToolCapability, builtinToolCapability, isReadOnlyTool, toolCapabilitySchema, type ToolCapabilityScope } from "@yesimbot/contracts";
import { AppError } from "@yesimbot/foundation";

import { TOOL_ERRORS } from "./errors.js";

/** Built-in declarations are authoritative; extension tools need a complete explicit declaration. */
export function declareBuiltinTools(tools: readonly AgentTool[], pluginId: string, currentPlatform?: string): AgentTool[] {
  return tools.map((tool) => {
    const capability = builtinToolCapability(pluginId, tool.name, currentPlatform) ?? tool.capability;
    const parsed = toolCapabilitySchema.safeParse(capability);
    return { ...tool, ...(parsed.success ? { capability: parsed.data, executionKind: parsed.data.executionKind } : { capability: undefined }) };
  });
}

/**
 * Core-owned final boundary, applied after all plugin filters and again at execution: a conversation is offered every
 * tool its platform, chat kind and owner support; write tools only where `writes` is true (`writeToolsOffered`).
 */
export function capabilityBoundary(scope: ToolCapabilityScope, writes = true): Pick<AgentPlugin, "filterTools" | "beforeToolCall"> {
  const conversation = Object.freeze({ platform: scope.platform, kind: scope.kind, owner: scope.owner === true });
  const toolsByName = new Map<string, AgentTool>();
  const allowed = (tool: AgentTool) => authorizeToolCapability({ conversation }, tool.capability).allowed && (writes || isReadOnlyTool(tool.capability));
  return {
    filterTools: (tools) => {
      toolsByName.clear();
      return tools.filter(allowed).map((tool) => {
        toolsByName.set(tool.name, tool);
        return typeof tool.execute !== "function"
          ? tool
          : {
              ...tool,
              execute(input, context) {
                if (!allowed(tool)) throw new AppError(TOOL_ERRORS.tool_capability_denied, { effect: "none" });
                return tool.execute(input, context);
              },
            };
      });
    },
    beforeToolCall: (call) => {
      const tool = toolsByName.get(call.toolName);
      return tool && allowed(tool) ? { type: "allow" } : { type: "block", reason: "这个工具在当前会话不可用", retry: false };
    },
  };
}
