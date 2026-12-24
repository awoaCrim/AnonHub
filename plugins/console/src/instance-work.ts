import type { AgentTool, AgentToolExecuteContext } from "@yesimbot/agent-runtime";
import { planSummary, taskReceipt, type TaskProgress, type TaskProgressDetail, type TaskRecord } from "koishi-plugin-yesimbot/kernel";
import { z } from "zod/v4";

import type { Host } from "./host.js";

/** Fixed task failures a tool may name; anything else is `instance_operation_failed`. */
export const WORK_ERRORS = ["task_not_found", "task_handoff_stale", "task_handoff_not_ready", "task_model_not_allowed", "task_model_unavailable"] as const;

const TASK_ID = /^[a-f0-9-]{36}$/;

const FINISHED_SHOWN = 20;

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "unknown"]);

/** The instance-management tool factory: authentication, role and error handling are its own. */
export type InstanceToolFactory = (
  name: string,
  description: string,
  write: boolean,
  shape: z.ZodRawShape,
  action: (value: Record<string, unknown>, authorize: () => void, execution: AgentToolExecuteContext) => Promise<unknown> | unknown,
) => AgentTool;

/**
 * The account holder's background tasks across every conversation of this instance, as the 任务 page shows and changes
 * them. Schedules have one set of tools of their own, `schedule_*`, which reach every conversation too.
 */
export function createWorkTools(ctx: Host, tool: InstanceToolFactory): { reads: AgentTool[]; writes: AgentTool[] } {
  const tasks = () => ctx.yesimbot.tasks;
  const taskId = (value: unknown) => {
    if (typeof value !== "string" || !TASK_ID.test(value)) throw Error("invalid_instance_request");
    return value;
  };

  const brief = async (rows: readonly TaskRecord[]) => {
    const progress = await tasks().progressLines(rows);
    return rows.map((row) => briefTask(row, progress.get(row.id)));
  };

  const reads = [
    tool(
      "instance_tasks",
      "查看本实例所有会话的后台任务（任务页上的全部任务），不只是当前会话。不带 id 返回简表：未结束的全部，已结束的最近 20 个，说明和结果只取开头，运行中的列出最近一步，conversation 是任务所属会话，schedule 是定时任务执行时它的计划 id；带 id 返回该任务的完整说明、结果和待处理的人工交接，还在运行的另有最近几步（做了什么、成败、耗时），id 是计划 id 时返回它最近各次执行的简表。",
      false,
      { id: z.string().max(36).optional() },
      async (value) => {
        const rows = [...(await tasks().store.list())].sort((a, b) => b.updatedAt - a.updatedAt);
        if (value.id !== undefined) {
          const id = taskId(value.id);
          const row = rows.find((item) => item.id === id);
          if (row) return fullTask(row, await tasks().progress(row));
          // A schedule's id stands for its runs (production, 2026-12-20: bots kept asking for a schedule by its id here).
          const runs = rows.filter((item) => scheduleOf(item) === id);
          if (!runs.length) throw Error("task_not_found");
          return { schedule: id, tasks: await brief(runs.slice(0, FINISHED_SHOWN)) };
        }
        const finished = (row: TaskRecord) => TERMINAL.has(row.status) || row.continuedBy !== undefined;
        const open = rows.filter((row) => !finished(row)),
          closed = rows.filter(finished);
        return {
          tasks: await brief([...open, ...closed.slice(0, FINISHED_SHOWN)]),
          ...(closed.length > FINISHED_SHOWN ? { olderFinished: closed.length - FINISHED_SHOWN } : {}),
        };
      },
    ),
  ];

  const writes = [
    tool(
      "instance_task_control",
      "管理本实例任一会话的后台任务：cancel 取消（已经发生的外部操作不会撤销）；update 把补充或后续要求交给它（instruction），已经结束的会带着之前的完整经过接着做；resolve_handoff 在用户说已完成人工处理后继续（handoffId 取自 instance_tasks，instruction 可写处理说明）。先用 instance_tasks 看清是哪个任务。",
      true,
      {
        id: z.string().max(36),
        action: z.enum(["cancel", "update", "resolve_handoff"]),
        instruction: z.string().max(32000).optional(),
        handoffId: z.string().max(36).optional(),
      },
      async (value, authorize) => {
        const id = taskId(value.id);
        const instruction = typeof value.instruction === "string" ? value.instruction.trim() : value.instruction;
        if (instruction !== undefined && typeof instruction !== "string") throw Error("invalid_instance_request");
        authorize();
        try {
          if (value.action === "cancel") return taskReceipt(await tasks().cancel(id));
          if (value.action === "update") {
            if (!instruction) throw Error("invalid_instance_request");
            return taskReceipt(await tasks().update(id, instruction));
          }
          if (value.action === "resolve_handoff") return taskReceipt(await tasks().resolveHandoff(id, taskId(value.handoffId), instruction ?? ""));
        } catch (cause) {
          // A task model error carries its code; the plain ones are their message.
          const code = cause instanceof Error ? ("code" in cause && typeof cause.code === "string" ? cause.code : cause.message) : "";
          throw Error(code, { cause });
        }
        throw Error("invalid_instance_request");
      },
    ),
  ];
  return { reads, writes };
}

const clip = (text: string | undefined, points = 100) => {
  if (text === undefined) return undefined;
  const chars = Array.from(text);
  return chars.length > points ? `${chars.slice(0, points).join("")}…` : text;
};

/** The schedule whose run a task is (its key is `schedule:<schedule id>:<occurrence>`). */
function scheduleOf(row: TaskRecord): string | undefined {
  return row.kind === "schedule" ? /^schedule:([^:]+):/.exec(row.key)?.[1] : undefined;
}

/** One task in the overview: its texts clipped. */
function briefTask(row: TaskRecord, progress?: TaskProgress) {
  const schedule = scheduleOf(row);
  return {
    id: row.id,
    conversation: row.channel,
    kind: row.kind,
    ...(schedule ? { schedule } : {}),
    status: row.status,
    instruction: clip(row.instruction),
    ...(row.plan?.length ? { plan: clip(planSummary(row.plan)) } : {}),
    ...progress,
    ...(row.result ? { result: clip(row.result) } : {}),
    ...(row.handoff?.state === "pending" ? { handoff: { id: row.handoff.id, state: row.handoff.state } } : {}),
    ...(row.continuedBy ? { continuedBy: row.continuedBy } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** One task in full, without its internal key, captured source or notification bookkeeping. */
function fullTask(row: TaskRecord, progress?: TaskProgressDetail) {
  return {
    id: row.id,
    conversation: row.channel,
    session: row.session,
    kind: row.kind,
    status: row.status,
    instruction: row.instruction,
    ...(row.modelRef ? { model: row.modelRef } : {}),
    ...(progress ? { progress } : {}),
    ...(row.plan?.length ? { plan: row.plan } : {}),
    ...(row.result ? { result: row.result } : {}),
    ...(row.handoff ? { handoff: row.handoff } : {}),
    ...(row.pauseReason ? { pauseReason: row.pauseReason } : {}),
    ...(row.continues ? { continues: row.continues } : {}),
    ...(row.continuedBy ? { continuedBy: row.continuedBy } : {}),
    ...(row.artifacts?.length ? { artifacts: row.artifacts } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
