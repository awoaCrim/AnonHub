import { modelFailureInfo, modelFailureMessage, type AgentDiagnostic, type ModelFailureInfo } from "@yesimbot/agent-runtime";
import { AppError } from "@yesimbot/foundation";

import { reportedTaskFailure, TASK_ERRORS, taskError } from "./errors.js";

/** The runtime diagnostic of a failed worker turn: already classified, but its message and cause stay private. */
const TURN_DIAGNOSTICS = new WeakMap<AppError, { readonly diagnostic: AgentDiagnostic; readonly diagnosticId: string }>();

/** How much of a long rejected draft is kept: some of its start and more of its end, where a conclusion usually is. */
const DRAFT_HEAD = 600;
const DRAFT_TAIL = 1400;

/** A worker turn that failed; its diagnostic is kept beside the error for {@link taskFailureReason}, never in its text. */
export function workerTurnFailed(diagnostic: AgentDiagnostic, diagnosticId: string): AppError {
  const error = taskError(TASK_ERRORS.task_worker_turn_failed, { effect: "unknown", detail: `diagnostic ${diagnosticId}` });
  TURN_DIAGNOSTICS.set(error, { diagnostic, diagnosticId });
  return error;
}

/**
 * The classification, with what the model service said about it (redacted); never request bodies or stack/cause text.
 * `activity` replaces the closing advice with what the worker did (`WorkerActivity.summary`).
 */
export function taskFailureReason(error: unknown, activity?: string): string {
  if (error instanceof AppError && (error.code === TASK_ERRORS.task_model_not_allowed || error.code === TASK_ERRORS.task_model_unavailable))
    return reportedTaskFailure(error)!;
  const turn = error instanceof AppError ? TURN_DIAGNOSTICS.get(error) : undefined;
  const diagnostic = turn?.diagnostic;
  const failure = taskModelFailure(error);
  const reason = failure
    ? modelFailureMessage(failure)
    : diagnostic?.name === "AgentProtocolError"
      ? "后台代理未成功提交终态报告。 [worker_report_not_accepted]"
      : (reportedTaskFailure(error) ?? "执行未完成。 [worker_failed]");
  const diagnosticId = turn && /^[a-zA-Z0-9_-]{1,128}$/.test(turn.diagnosticId) ? turn.diagnosticId : undefined;
  return `${reason}${diagnosticId ? ` 诊断编号：${diagnosticId}` : ""}\n${activity ?? "已执行的操作不会自动重跑；请先核实已完成的操作和工具结果。"}`;
}

/** How the model failed the run, as the model service put it; none when the trouble was not the model's. */
export function taskModelFailure(error: unknown): ModelFailureInfo | undefined {
  const diagnostic = error instanceof AppError ? TURN_DIAGNOSTICS.get(error)?.diagnostic : undefined;
  if (!diagnostic?.modelFailure) return modelFailureInfo(error);
  return diagnosticFailure(diagnostic);
}

/** What a passing failure of the model service that a worker now waits out was, as the service put it (redacted). */
export function outageReason(diagnostic: AgentDiagnostic): string {
  return modelFailureMessage(diagnostic.modelFailure ? diagnosticFailure(diagnostic) : { kind: "unavailable" });
}

/**
 * A rejected model-authored report is a draft, not an accepted result or a raw service error. A long one keeps its
 * start and its end, where a worker writes its conclusion. Redacted before clipping, so a cut never leaves part of a secret.
 */
export function rejectedTaskReportDraft(result: string): string {
  let text = result;
  for (const [name, secret] of Object.entries(process.env)) {
    if (secret && /key|token|secret|pass|credential|cookie/i.test(name)) {
      for (const value of [secret, encodeURIComponent(secret)]) text = text.split(value).join("[redacted]");
    }
  }
  const redacted = text
    .replace(/\b(?:bearer|basic)\s+\S+/gi, "[redacted]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|AIza)[\w-]+/g, "[redacted]")
    .replace(/((?:authorization|api[_-]?key|token|password|secret|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[redacted]")
    .replace(/https?:\/\/[^\s<>"']+/gi, (raw) => {
      try {
        const url = new URL(raw);
        url.username = "";
        url.password = "";
        url.search = "";
        url.hash = "";
        return url.toString();
      } catch {
        return "[redacted URL]";
      }
    });
  return redacted.length > DRAFT_HEAD + DRAFT_TAIL ? `${redacted.slice(0, DRAFT_HEAD)}\n…\n${redacted.slice(-DRAFT_TAIL)}` : redacted;
}

function diagnosticFailure(diagnostic: AgentDiagnostic): ModelFailureInfo {
  return {
    kind: diagnostic.modelFailure!,
    ...(Number.isInteger(diagnostic.status) && diagnostic.status! >= 100 && diagnostic.status! <= 599 ? { status: diagnostic.status } : {}),
    ...(diagnostic.said ? { said: diagnostic.said } : {}),
  };
}
