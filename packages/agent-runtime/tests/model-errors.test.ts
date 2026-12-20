import { AppError } from "@yesimbot/foundation";
import { APICallError } from "ai";
import { describe, expect, it } from "vitest";

import { formatErrorCause } from "../src/errors.js";
import { classifyModelError, markModelError, modelFailureInfo } from "../src/model-errors.js";

describe("safe model failure categories", () => {
  it.each([
    [401, {}, "authentication"],
    [403, {}, "permission"],
    // A relay's used-up daily quota (production, 2026-12-20).
    [403, { error: { message: "今日 gpt-x 全站额度已用完，北京时间 0 点恢复，其他模型可继续使用。" } }, "quota"],
    [403, { error: { message: "user quota is not enough" } }, "quota"],
    [402, {}, "quota"],
    [429, { error: { code: "insufficient_quota", message: "secret upstream response" } }, "quota"],
    [400, { error: { code: "context_length_exceeded" } }, "context_limit"],
    [400, { error: { type: "invalid_request_error", message: "prompt is too long: secret prompt" } }, "context_limit"],
    [429, {}, "rate_limit"],
    [503, {}, "unavailable"],
    [408, {}, "timeout"],
    [400, {}, "invalid_request"],
  ])("classifies %s as %s, with what the service said and no request data", (statusCode, data, expected) => {
    const error = new APICallError({
      message: "service message",
      url: "https://secret.invalid",
      requestBodyValues: { prompt: "secret request" },
      statusCode: statusCode as number,
      data,
    });
    expect(classifyModelError(error).kind).toBe(expected);
    expect(formatErrorCause(error)).toContain(`[${expected}:`);
    const said = (data as { error?: { message?: string } }).error?.message ?? "service message";
    expect(formatErrorCause(error)).toContain(`模型服务的说明：${said}`);
    expect(formatErrorCause(error)).not.toMatch(/secret request|secret\.invalid/);
  });
  it("keeps what the service said without the credentials in it", () => {
    const error = new APICallError({
      message: "x",
      url: "https://model.invalid",
      requestBodyValues: {},
      statusCode: 400,
      data: { error: { message: "今天暂时不能发图片哦 Bearer abcdefgh123 see https://u:p@host.invalid/a?key=1" } },
    });
    expect(classifyModelError(error)).toEqual({
      kind: "invalid_request",
      status: 400,
      said: "今天暂时不能发图片哦 Bearer [redacted] see https://host.invalid/a",
    });
  });
  it("follows the final SDK retry cause and preserves ordinary tool errors", () => {
    const original = Object.assign(new Error("secret socket details"), { code: "ETIMEDOUT" });
    const tagged = markModelError(original);
    expect(tagged).toBe(original);
    const retry = Object.assign(new Error("secret retry body"), { errors: [original], lastError: original });
    expect(modelFailureInfo(retry)).toEqual({ kind: "timeout" });
    expect(formatErrorCause(retry)).not.toContain("secret");
    expect(formatErrorCause(new Error("ordinary tool failure"))).toBe("Error: ordinary tool failure");
    expect(formatErrorCause(markModelError("secret primitive error"))).not.toContain("secret");
    expect(classifyModelError(Object.assign(new Error("image unsupported"), { name: "AI_UnsupportedFunctionalityError" })).kind).toBe("invalid_request");
  });
  it("keeps where an unclassified connection broke, without provider prose", () => {
    const socket = Object.assign(new Error("other side closed"), { name: "SocketError", code: "UND_ERR_SOCKET" });
    const fetch = new TypeError("fetch failed", { cause: socket });
    expect(classifyModelError(fetch)).toEqual({ kind: "network", cause: "TypeError <- SocketError(UND_ERR_SOCKET: other side closed)" });
    const part = { code: 500, status: "INTERNAL", message: "secret provider prose" };
    expect(classifyModelError(part)).toEqual({ kind: "network", cause: "Error(500 INTERNAL)" });
    expect(formatErrorCause(markModelError(part))).toBe("模型服务连接失败。 [network]");
  });
  it("tells a request held back before sending from a broken connection", () => {
    // A privacy guard that cannot read the text refuses the same request every time: no outage to wait out.
    const refused = new AppError("privacy_text_unreadable", { status: 500, retryable: false });
    expect(classifyModelError(refused)).toEqual({ kind: "refused", cause: "privacy_text_unreadable" });
    expect(formatErrorCause(markModelError(refused))).toBe("请求在发出前被本地拦下。 [refused]");
    // A local error that may pass (model still loading, transport down) keeps its outage category.
    const loading = new AppError("privacy_model_unavailable", { status: 503, retryable: true });
    expect(classifyModelError(loading).kind).toBe("network");
  });
});
