import { AppError, contentHash, isRecord } from "@yesimbot/foundation";
import { formatParts, type Part } from "koishi-plugin-yesimbot/kernel";

import { MCP_ERRORS } from "./errors.js";

/** A confirmation is only accepted when this exact message shape arrives in the current turn. */
const CONFIRMATION_PATTERN = /^确认\s+([A-Za-z0-9]{6})$/;

const TOKEN_SPLITTER = /[^a-z0-9]+/;

const CAMEL_BOUNDARY = /([a-z0-9])([A-Z])/g;

const ACRONYM_BOUNDARY = /([A-Z]+)([A-Z][a-z])/g;

/**
 * Verbs that change remote state. Absence of any signal is treated as a side effect (fail-closed), so
 * this list only needs to catch the tools that could otherwise look read-only.
 */
const SIDE_EFFECT_TOKENS: ReadonlySet<string> = new Set([
  "accept",
  "activate",
  "add",
  "adjust",
  "apply",
  "approve",
  "authorize",
  "bind",
  "buy",
  "cancel",
  "capture",
  "checkout",
  "claim",
  "close",
  "commit",
  "complete",
  "confirm",
  "create",
  "deactivate",
  "decrease",
  "delete",
  "disable",
  "downgrade",
  "edit",
  "enable",
  "exchange",
  "execute",
  "export",
  "finish",
  "import",
  "increase",
  "insert",
  "invoke",
  "merge",
  "modify",
  "notify",
  "pay",
  "payment",
  "place",
  "prepay",
  "purchase",
  "push",
  "recharge",
  "receive",
  "redeem",
  "refund",
  "register",
  "reject",
  "remove",
  "reopen",
  "repay",
  "restart",
  "resume",
  "retry",
  "rollback",
  "save",
  "send",
  "set",
  "settle",
  "start",
  "stop",
  "submit",
  "subscribe",
  "suspend",
  "topup",
  "transfer",
  "unbind",
  "undo",
  "unsubscribe",
  "update",
  "upgrade",
  "upload",
  "withdraw",
  "action",
  "actions",
  "command",
  "manage",
  "management",
  "operation",
  "operations",
  "perform",
  "process",
  "run",
  "task",
]);

/** Explicit read-only vocabulary. A tool must match one of these and no side-effect signal to pass. */
const READ_ONLY_TOKENS: ReadonlySet<string> = new Set([
  "browse",
  "calc",
  "calculate",
  "check",
  "compare",
  "compute",
  "describe",
  "estimate",
  "fetch",
  "find",
  "get",
  "help",
  "inspect",
  "list",
  "lookup",
  "ping",
  "preview",
  "query",
  "read",
  "recommend",
  "retrieve",
  "search",
  "show",
  "suggest",
  "version",
  "view",
]);

const SIDE_EFFECT_PHRASES: readonly string[] = [
  "下单",
  "支付",
  "付款",
  "结账",
  "结算",
  "扣款",
  "退款",
  "退货",
  "提现",
  "转账",
  "充值",
  "购买",
  "下单支付",
  "创建订单",
  "新建订单",
  "生成订单",
  "提交订单",
  "取消订单",
  "完成订单",
  "关闭订单",
  "确认订单",
  "提交",
  "取消",
  "删除",
  "移除",
  "修改",
  "更新",
  "设置",
  "保存",
  "新增",
  "添加",
  "申请",
  "绑定",
  "解绑",
  "领取",
  "兑换",
  "核销",
  "撤销",
  "回滚",
  "发货",
  "收货",
  "预订",
  "预定",
  "预约",
  "接单",
  "拒单",
  "审批",
  "审核",
  "授权",
  "注册",
  "订阅",
  "退订",
  "发送",
  "推送",
  "通知",
  "上报",
  "上传",
  "开票",
  "操作",
];

const READ_ONLY_PHRASES: readonly string[] = ["查询", "检索", "搜索", "获取", "查看", "预览", "检查", "读取", "列出", "推荐", "计算", "估算", "对比", "比较"];

export type ToolRisk = "read-only" | "side-effect";

export type ConfirmationBlockReason =
  | "args-unhashable"
  | "trusted-actor-unavailable"
  | "actor-mismatch"
  | "awaiting-confirmation"
  | "short-code-mismatch"
  | "stale-pending";

export type ConfirmationCarrier = "raw-yesimbot.message" | "normalized-user";

export type ConfirmationCodeState = "absent" | "valid" | "invalid";

export interface ConfirmationMessageObservation {
  readonly carrier: ConfirmationCarrier;
  /** Platform message id carried by raw yesimbot.message; absent on normalized model messages. */
  readonly platformMessageId?: string;
  /** Agent message id, useful for correlating a normalized carrier without mistaking it for a platform id. */
  readonly agentMessageId?: string;
  readonly actorId?: string;
  readonly codeState: ConfirmationCodeState;
}

export interface ConfirmationInputObservation {
  readonly carriers: readonly ConfirmationMessageObservation[];
  readonly latest?: ConfirmationMessageObservation;
  readonly code?: string;
}

interface ConfirmationCarrierValue {
  readonly observation: ConfirmationMessageObservation;
  readonly content: unknown;
  readonly code?: string;
}

export function classifyToolRisk(toolName: string, description?: string | null): ToolRisk {
  const signal = `${toolName} ${description ?? ""}`;
  const tokens = tokenize(signal);

  if (hasAnyToken(tokens, SIDE_EFFECT_TOKENS) || hasAnyPhrase(signal, SIDE_EFFECT_PHRASES)) {
    return "side-effect";
  }
  if (hasAnyToken(tokens, READ_ONLY_TOKENS) || hasAnyPhrase(signal, READ_ONLY_PHRASES)) {
    return "read-only";
  }

  // Unknown vocabulary is never assumed safe.
  return "side-effect";
}

/** Deterministic JSON with recursively sorted object keys; array order is preserved. */
export function canonicalizeArgs(value: unknown): string {
  return serializeValue(value, new Set<object>());
}

export function hashArgs(args: unknown): string {
  return contentHash(canonicalizeArgs(args));
}

export function extractTextFromUserContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const candidate = part as { type?: unknown; text?: unknown };
    if (candidate.type === "text" && typeof candidate.text === "string") {
      parts.push(candidate.text);
    }
  }
  return parts.join("\n");
}

/**
 * Inspects all current-turn user carriers in arrival order, while selecting only the newest one for
 * authorization. The observation is intentionally metadata-only: it never exposes message text.
 */
export function inspectLatestConfirmationInput(messages: readonly unknown[] | undefined): ConfirmationInputObservation {
  const carriers = collectConfirmationCarriers(messages);
  const observations = carriers.map(({ observation }) => observation);
  const latest = observations.at(-1);
  const latestValue = carriers.at(-1);
  return {
    carriers: observations,
    ...(latest ? { latest } : {}),
    ...(latestValue?.code ? { code: latestValue.code } : {}),
  };
}

/** A stored message as the model reads it: `确认 <短码>` must be all of it, a mention or picture beside it included. */
function messageMarkup(parts: unknown): string {
  try {
    return Array.isArray(parts) ? formatParts(parts as Part[]) : "";
  } catch {
    return "";
  }
}

function collectConfirmationCarriers(messages: readonly unknown[] | undefined): ConfirmationCarrierValue[] {
  if (!Array.isArray(messages)) return [];

  const carriers: ConfirmationCarrierValue[] = [];
  for (const message of messages) {
    if (!isRecord(message)) continue;
    if (message.role === "user") {
      carriers.push(inspectConfirmationCarrier("normalized-user", message.content, undefined, nonEmptyString(message.id)));
      continue;
    }
    if (message.role !== "custom" || message.type !== "yesimbot.message") continue;

    const data = isRecord(message.data) ? message.data : undefined;
    const user = data && isRecord(data.user) ? data.user : undefined;
    carriers.push(
      inspectConfirmationCarrier(
        "raw-yesimbot.message",
        messageMarkup(data?.parts),
        nonEmptyString(data?.messageId),
        nonEmptyString(message.id),
        nonEmptyString(user?.id),
      ),
    );
  }
  return carriers;
}

function inspectConfirmationCarrier(
  carrier: ConfirmationCarrier,
  content: unknown,
  platformMessageId?: string,
  agentMessageId?: string,
  actorId?: string,
): ConfirmationCarrierValue {
  const text = extractTextFromUserContent(content).trim();
  const match = text.length > 0 ? CONFIRMATION_PATTERN.exec(text) : undefined;
  return {
    content,
    observation: {
      carrier,
      ...(platformMessageId ? { platformMessageId } : {}),
      ...(agentMessageId ? { agentMessageId } : {}),
      ...(actorId ? { actorId } : {}),
      codeState: text.length === 0 ? "absent" : match ? "valid" : "invalid",
    },
    ...(match?.[1] ? { code: match[1].toUpperCase() } : {}),
  };
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function tokenize(input: string): Set<string> {
  const spaced = input.replace(ACRONYM_BOUNDARY, "$1 $2").replace(CAMEL_BOUNDARY, "$1 $2").toLowerCase();
  const tokens = new Set<string>();
  for (const token of spaced.split(TOKEN_SPLITTER)) {
    if (token.length > 0) {
      tokens.add(token);
    }
  }
  return tokens;
}

function hasAnyToken(tokens: ReadonlySet<string>, vocabulary: ReadonlySet<string>): boolean {
  for (const token of tokens) {
    if (vocabulary.has(token)) {
      return true;
    }
  }
  return false;
}

function hasAnyPhrase(signal: string, phrases: readonly string[]): boolean {
  return phrases.some((phrase) => signal.includes(phrase));
}

function serializeValue(value: unknown, seen: Set<object>): string {
  if (value === null) {
    return "null";
  }

  switch (typeof value) {
    case "boolean": {
      return value ? "true" : "false";
    }
    case "number": {
      if (!Number.isFinite(value)) {
        throw new AppError(MCP_ERRORS.mcp_confirmation_args_unsupported, { effect: "none", detail: "non-finite number" });
      }
      return JSON.stringify(value);
    }
    case "string": {
      return JSON.stringify(value);
    }
    case "object": {
      if (seen.has(value)) {
        throw new AppError(MCP_ERRORS.mcp_confirmation_args_unsupported, { effect: "none", detail: "circular reference" });
      }
      seen.add(value);
      try {
        return Array.isArray(value) ? serializeArray(value, seen) : serializeObject(value as Record<string, unknown>, seen);
      } finally {
        seen.delete(value);
      }
    }
    default: {
      throw new AppError(MCP_ERRORS.mcp_confirmation_args_unsupported, { effect: "none", detail: `unsupported type ${typeof value}` });
    }
  }
}

function serializeArray(value: readonly unknown[], seen: Set<object>): string {
  const parts: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    // JSON.stringify renders array holes and undefined as null.
    parts.push(item === undefined ? "null" : serializeValue(item, seen));
  }
  return `[${parts.join(",")}]`;
}

function serializeObject(value: Record<string, unknown>, seen: Set<object>): string {
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${serializeValue(value[key], seen)}`);
  return `{${parts.join(",")}}`;
}
