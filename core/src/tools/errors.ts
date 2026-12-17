import { defineErrors } from "@yesimbot/foundation";

/** Refusals of the tool boundary: a tool this conversation is not offered. */
export const TOOL_ERRORS = defineErrors({
  tool_capability_denied: { model: "这个工具在当前会话不可用。", user: "这个工具在当前会话不可用。", status: 403 },
});
