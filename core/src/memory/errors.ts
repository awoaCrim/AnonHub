import { AppError, defineErrors, toToolResult, type ErrorEffect, type ToolFailure } from "@yesimbot/foundation";

/** An AppError's `message` is its code. The console's memory pages match `memory_not_found`, `memory_revision_conflict` and `invalid_memory_content` by name. */
export const MEMORY_ERRORS = defineErrors({
  memory_not_found: { model: "本会话里找不到这段记忆。", user: "找不到这段记忆。", status: 404 },
  memory_revision_conflict: { model: "这段记忆已被修改，请重新读取后再改。", user: "这段记忆已被修改，请刷新后再试。", status: 409 },
  invalid_memory_content: { model: "记忆内容为空或含有凭据。", user: "记忆内容为空或含有凭据。", status: 400 },
  memory_content_empty: { model: "主题和正文都不能为空", user: "主题和正文都不能为空。", status: 400 },
  memory_summary_required: { model: "这是新主题，要写 summary（一句话说明这篇记的是什么）", user: "新主题要写一句概要。", status: 400 },
  memory_credential: { model: "记忆内容里有密码、token 等凭据，不能记", user: "记忆内容里有凭据，不能记。", status: 400 },
  memory_id_too_short: { model: "段落 ID 至少写前 8 位", user: "段落 ID 至少写前 8 位。", status: 400 },
  memory_id_ambiguous: { model: "这个 ID 前缀对应多段记忆，请写完整 ID", user: "这个 ID 前缀对应多段记忆。", status: 409 },
  memory_sources_required: { model: "要给出至少一条证据消息（sources 填 messageId）", user: "要给出至少一条证据消息。", status: 400 },
  memory_source_missing: {
    model: "证据消息不存在、不唯一或不在本会话里：sources 要逐字复制本会话消息的 messageId",
    user: "证据消息不存在或不在本会话里。",
    status: 404,
  },
  memory_source_credential: { model: "证据消息里有凭据，不能作为记忆证据", user: "证据消息里有凭据，不能作为记忆证据。", status: 400 },
  memory_not_offered: { model: "这段记忆不在本次待整理的内容里", user: "这段记忆不在本次待整理的内容里。", status: 400 },
});

export type MemoryErrorCode = keyof typeof MEMORY_ERRORS;

/** A refusal made before anything was written; `detail` goes to the logs only. */
export function refuse(code: MemoryErrorCode, detail?: string, effect: ErrorEffect = "none"): AppError {
  return new AppError(code, { effect, ...(detail === undefined ? {} : { detail }) });
}

/**
 * Wraps a tool's `execute` so a refusal reaches the model as `{ ok: false, error: { code, message, retryable }, effect }`
 * with the registered Chinese text; any other failure still throws.
 */
export function guarded<IN, OUT, CONTEXT = unknown>(
  execute: (input: IN, context: CONTEXT) => Promise<OUT> | OUT,
): (input: IN, context: CONTEXT) => Promise<OUT | ToolFailure> {
  return async (input, context) => {
    try {
      return await execute(input, context);
    } catch (cause) {
      if (cause instanceof AppError && cause.code in MEMORY_ERRORS) return toToolResult(cause);
      throw cause;
    }
  };
}
