import { AppError, redact } from "@yesimbot/foundation";
import { APICallError } from "ai";

const tagged = new WeakMap<object, ModelFailureInfo>();
/** How much of a model service's own error message is kept. */
const SAID_CHARS = 300;

export type ModelFailure =
  | "authentication"
  | "permission"
  | "quota"
  | "context_limit"
  | "rate_limit"
  | "unavailable"
  | "invalid_request"
  | "invalid_response"
  | "network"
  | "timeout"
  | "refused"
  | "cancelled";

export interface ModelFailureInfo {
  readonly kind: ModelFailure;
  readonly status?: number;
  readonly requestId?: string;
  /** For an unclassified failure: the error chain's names and system codes, never provider prose or request data. */
  readonly cause?: string;
  /**
   * What the model service said about it (its error message), redacted and clipped: often the only lead on what to do,
   * like 「今天暂时不能发图片」 or a daily quota used up (preview, 2026-12-20: without it the main bot retried the same
   * rejected screenshots thirteen times).
   */
  readonly said?: string;
}
/** Classify by status, code and message; no request data or credentials enter the result. */
export function classifyModelFailure(status?: number, code = "", message = ""): ModelFailure {
  if (
    /context_length_exceeded|input_token_limit_exceeded|prompt_too_long|context_window_exceeded/.test(code) ||
    ((status === 400 || status === 413) &&
      /context (?:length|window)|too many (?:input )?tokens|prompt is too long|exceeds? (?:the )?(?:maximum|token)/i.test(message))
  )
    return "context_limit";
  if (status === 401 || code === "authentication_error" || code === "invalid_api_key") return "authentication";
  // Before 403: relays refuse a used-up quota with 403 (production, 2026-12-20: 「今日 … 全站额度已用完，北京时间 0 点恢复」).
  if (
    status === 402 ||
    /insufficient_quota|insufficient_user_quota|quota_exceeded|billing_hard_limit_reached|credit_balance_too_low/.test(code) ||
    ((status === 400 || status === 403 || status === 429) &&
      /insufficient (?:quota|credit|balance)|quota (?:is not enough|exceeded|exhausted)|credit balance.*too low|billing hard limit|额度(?:已)?(?:用完|用尽|耗尽|不足)|余额不足/i.test(
        message,
      ))
  )
    return "quota";
  if (status === 403 || code === "permission_error") return "permission";
  if (status === 429 || code === "rate_limit_error") return "rate_limit";
  if (status === 408 || status === 504) return "timeout";
  if (status !== undefined && status >= 500 && status <= 599) return "unavailable";
  return status === undefined ? "network" : "invalid_request";
}

export function classifyModelError(error: unknown): ModelFailureInfo {
  const seen = new Set<unknown>();
  const trail: string[] = [];
  for (let depth = 0; depth < 8 && object(error) && !seen.has(error); depth++) {
    seen.add(error);
    trail.push(errorTrailItem(error));
    const saved = tagged.get(error);
    if (saved) return saved;
    if (APICallError.isInstance(error)) {
      const status = error.statusCode;
      let data: unknown = error.data;
      if (!data && error.responseBody && error.responseBody.length <= 65536) {
        try {
          data = JSON.parse(error.responseBody);
        } catch {
          /* not JSON */
        }
      }
      const detail = object(data) && object(data.error) ? data.error : data;
      const code = object(detail) ? [detail.code, detail.type, detail.status].filter((value) => typeof value === "string").join(" ") : "";
      const message = object(detail) && typeof detail.message === "string" ? detail.message : error.message;
      const said = redact(message.replace(/\s+/g, " ").trim()).slice(0, SAID_CHARS);
      if (status !== undefined) return { kind: classifyModelFailure(status, code, message), status, ...(said ? { said } : {}) };
    }
    // Held back before it was sent (by this program itself): retrying the same request is refused the same way.
    if (error instanceof AppError && !error.retryable) return { kind: "refused", cause: error.code };
    if (error.name === "AbortError" || error.name === "ResponseAborted") return { kind: "cancelled" };
    if (error.name === "TimeoutError" || error.code === "ETIMEDOUT" || (typeof error.code === "string" && /_TIMEOUT$/.test(error.code)))
      return { kind: "timeout" };
    if (typeof error.name === "string" && /(?:JSONParse|TypeValidation|InvalidResponseData|NoContentGenerated)/.test(error.name))
      return { kind: "invalid_response" };
    // Raised by the SDK before anything is sent: its own message names the argument, and it is the only lead there is.
    if (typeof error.name === "string" && /(?:UnsupportedFunctionality|InvalidArgument|InvalidPrompt|NoSuchModel|LoadSetting)/.test(error.name))
      return { kind: "invalid_request", cause: `${error.name}${typeof error.message === "string" ? `: ${error.message.slice(0, 300)}` : ""}` };
    if (error.name === "AI_LoadAPIKeyError") return { kind: "authentication" };
    error = error.lastError ?? (Array.isArray(error.errors) ? error.errors.at(-1) : undefined) ?? error.cause;
  }
  return { kind: "network", ...(trail.length ? { cause: trail.join(" <- ") } : {}) };
}

/**
 * A system error's code and message (`read ECONNRESET`, `other side closed`) say where a connection broke; an error part
 * of a model stream (`{ code: 500, status: "INTERNAL" }`) keeps only its code and status.
 */
function errorTrailItem(error: Record<string, unknown>): string {
  const name = typeof error.name === "string" ? error.name : "Error";
  if (typeof error.code === "string") return `${name}(${error.code}${typeof error.message === "string" ? `: ${error.message.slice(0, 160)}` : ""})`;
  const tags = [error.code, error.status].filter((value) => typeof value === "number" || typeof value === "string");
  return tags.length ? `${name}(${tags.join(" ")})` : name;
}

/** Keep the SDK error identity and retry flags intact. */
export function markModelError<T>(error: T, requestId?: string): T | Error {
  const target = object(error) ? error : new Error("Model request failed");
  tagged.set(target, { ...classifyModelError(error), ...(requestId ? { requestId } : {}) });
  return target;
}

/** Only marked model failures (or SDK HTTP errors) receive the safe public summary. */
export function modelFailureInfo(error: unknown): ModelFailureInfo | undefined {
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8 && object(error) && !seen.has(error); depth++) {
    seen.add(error);
    const info = tagged.get(error);
    if (info) return info;
    if (APICallError.isInstance(error)) return classifyModelError(error);
    error = error.lastError ?? (Array.isArray(error.errors) ? error.errors.at(-1) : undefined) ?? error.cause;
  }
}

export function modelFailureMessage(info: ModelFailureInfo): string {
  const messages: Record<ModelFailure, string> = {
    authentication: "模型认证失败，请检查密钥。",
    permission: "模型请求没有权限。",
    quota: "模型服务额度不足。",
    context_limit: "模型上下文超出限制。",
    rate_limit: "模型请求受到限流。",
    unavailable: "模型服务暂时不可用。",
    invalid_request: "模型服务拒绝了请求参数。",
    invalid_response: "模型服务返回了无效响应。",
    network: "模型服务连接失败。",
    timeout: "模型请求超时。",
    refused: "请求在发出前被本地拦下。",
    cancelled: "模型请求已取消。",
  };
  return `${messages[info.kind]} [${info.kind}${info.status === undefined ? "" : `:${info.status}`}]${info.said ? ` 模型服务的说明：${info.said}` : ""}`;
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object";
