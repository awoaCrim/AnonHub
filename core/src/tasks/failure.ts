import { modelFailureInfo, modelFailureMessage, type AgentDiagnostic, type ModelFailureInfo } from "@yesimbot/agent-runtime";
import { AppError } from "@yesimbot/foundation";

import { reportedTaskFailure, TASK_ERRORS, taskError } from "./errors.js";

/** The runtime diagnostic of a failed worker turn: already classified, but its message and cause stay private. */
const TURN_DIAGNOSTICS = new WeakMap<AppError, { readonly diagnostic: AgentDiagnostic; readonly diagnosticId: string }>();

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

/** A passing failure of the model service that a worker now waits out, as the service put it (redacted). */
export function outageFailure(diagnostic: AgentDiagnostic): ModelFailureInfo {
  return diagnostic.modelFailure ? diagnosticFailure(diagnostic) : { kind: "unavailable" };
}

function diagnosticFailure(diagnostic: AgentDiagnostic): ModelFailureInfo {
  return {
    kind: diagnostic.modelFailure!,
    ...(Number.isInteger(diagnostic.status) && diagnostic.status! >= 100 && diagnostic.status! <= 599 ? { status: diagnostic.status } : {}),
    ...(diagnostic.said ? { said: diagnostic.said } : {}),
  };
}
