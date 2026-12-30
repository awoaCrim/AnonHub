import { isOwnerChat } from "@yesimbot/contracts/platforms";
import { AppError, errorFields, logger, toHttp } from "@yesimbot/foundation";
import { SCHEDULE_ERRORS, type CoreService, type ScheduleManager } from "koishi-plugin-yesimbot/kernel";
import { z } from "zod/v4";

import { readAdminLoginBody, type AdminAuth } from "../admin-auth.js";
import type { BotGroups } from "../bot-groups.js";
import type { Host } from "../host.js";
import type { ScheduledTask, ScheduleRun, ScheduleRunResult, ScheduleRunsSnapshot, SchedulesSnapshot } from "../shared/schedules.js";
import { authorizeOwner } from "./plugins.js";

export const SCHEDULES_PATH = "/yesimbot/api/v1/schedules";

const log = logger("console.schedules");

const text = (max: number) => z.string().trim().min(1).max(max);

/** What the page may change; an empty `agent` gives the schedule back to the conversation's bot, an empty `groupId` takes it out of its group. */
const PATCH = z
  .strictObject({
    title: text(120),
    prompt: text(16_000),
    agent: z.string().max(40),
    groupId: z.string().max(36),
    purpose: z.enum(["task", "heartbeat"]),
    delivery: z.enum(["channel", "silent"]),
    kind: z.enum(["once", "cron"]),
    at: text(40),
    cron: text(200),
    timeZone: text(64),
    // Empty: done every time again.
    watch: z.string().trim().max(4_000),
    // Pausing and resuming; cancelling is 删除.
    state: z.enum(["enabled", "paused"]),
  })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0)
  .refine(({ kind, at, cron }) => (kind === "once" ? !!at && !cron : kind === "cron" ? !!cron && !at : !at && !cron));

const CHANGE = z.strictObject({ id: text(128), revision: z.string().regex(/^[a-f0-9]{64}$/), patch: PATCH.optional() });

const RUN = z.strictObject({ id: text(128), skipCheck: z.boolean().optional() });

type SchedulePatch = z.output<typeof PATCH>;

const runErrors: Record<string, string> = {
  turn_failed: "执行轮次失败，未确认任务完成。",
  turn_aborted: "执行轮次被中止，结果需要核实。",
  submission_failed: "无法提交计划执行，未确认任务完成。",
  runtime_closed: "运行环境已停止，本次执行被中断。",
  process_interrupted: "进程中断，执行结果需要核实；未自动重新执行。",
  conversation_busy: "当前会话正忙，本次检查已跳过。",
  previous_running: "上一次检查仍在执行，本次检查已跳过。",
  concurrency_limit: "同时执行的计划已达上限，本次已跳过。",
  overdue: "计划到期时运行环境不可用，已跳过。",
  task_failed: "后台执行没有完成。",
  task_stopped: "后台执行被取消，或超过时限已停止。",
  task_unconfirmed: "后台执行有操作结果未确认，需要核实；未自动重新执行。",
};

/** Core's schedules while it runs. */
export function scheduleManager(ctx: Host): ScheduleManager | undefined {
  return (ctx.get("yesimbot") as CoreService | undefined)?.schedules;
}

export function installSchedules(ctx: Host, auth: AdminAuth, groups: BotGroups) {
  ctx.server.get(`${SCHEDULES_PATH}/:id/runs`, async (http) => {
    if (!authorizeOwner(http, auth)) return;
    try {
      const id = http.params.id;
      const before = http.query.before;
      if (
        typeof id !== "string" ||
        !id ||
        id.length > 128 ||
        (before !== undefined && (typeof before !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(before))) ||
        Object.keys(http.query).some((key) => key !== "before")
      )
        throw new AppError(SCHEDULE_ERRORS.invalid_schedule_cursor, { effect: "none" });
      const manager = scheduleManager(ctx);
      if (!manager) throw new AppError(SCHEDULE_ERRORS.schedules_unavailable, { effect: "none" });
      const snapshot = await manager.runs(id, before as string | undefined);
      if (!authorizeOwner(http, auth)) return;
      http.body = {
        runs: snapshot.runs.filter((run) => run.scheduleId === id).map(projectRun),
        nextCursor: snapshot.nextCursor,
        retainedLimit: snapshot.retainedLimit,
      } satisfies ScheduleRunsSnapshot;
    } catch (cause) {
      if (!authorizeOwner(http, auth)) return;
      refuse(http, cause);
    }
  });

  ctx.server.get(SCHEDULES_PATH, async (http) => {
    // Members are relayed to their own isolated runtime before this route. Never expose parent tasks.
    if (!authorizeOwner(http, auth)) return;
    try {
      const manager = scheduleManager(ctx);
      if (!manager) {
        http.body = { available: false, tasks: [] } satisfies SchedulesSnapshot;
        return;
      }
      const rows = await manager.list();
      if (!authorizeOwner(http, auth)) return;
      http.body = {
        available: true,
        timeZone: ctx.clock.timeZone,
        tasks: rows.map(projectTask).sort((a, b) => {
          if (a.nextRunAt === null && b.nextRunAt !== null) return 1;
          if (a.nextRunAt !== null && b.nextRunAt === null) return -1;
          return (a.nextRunAt ?? "").localeCompare(b.nextRunAt ?? "") || a.id.localeCompare(b.id);
        }),
      } satisfies SchedulesSnapshot;
    } catch (error) {
      log.warn("schedules.list_failed", { ...errorFields(error) });
      if (!authorizeOwner(http, auth)) return;
      http.status = 503;
      http.body = { message: "schedules_unavailable" };
    }
  });

  /** Has a plan done now, beside its own times. */
  ctx.server.post(`${SCHEDULES_PATH}/run`, async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    const authorized = () => authorizeOwner(http, auth, true);
    try {
      const { success, data, error } = RUN.safeParse(await readAdminLoginBody(http, 1024).catch(() => undefined));
      if (!authorized()) return;
      if (!success) throw new AppError(SCHEDULE_ERRORS.invalid_schedule, { effect: "none", cause: error });
      const manager = scheduleManager(ctx);
      if (!manager) throw new AppError(SCHEDULE_ERRORS.schedules_unavailable, { effect: "none" });
      const started = await manager.run(data.id, { skipCheck: data.skipCheck });
      const task = await readBack(manager, data.id);
      if (authorized()) http.body = { started, ...(task ? { task } : {}) } satisfies ScheduleRunResult;
    } catch (cause) {
      if (authorized()) refuse(http, cause);
    }
  });

  for (const operation of ["update", "delete"] as const) {
    ctx.server.post(`${SCHEDULES_PATH}/${operation}`, async (http) => {
      if (!authorizeOwner(http, auth, true)) return;
      const authorized = () => authorizeOwner(http, auth, true);
      try {
        const input = await changeOf(http, operation);
        if (!authorized()) return;
        const manager = scheduleManager(ctx);
        if (!manager) throw new AppError(SCHEDULE_ERRORS.schedules_unavailable, { effect: "none" });
        if (input.patch) {
          await checkScheduleGroup(manager, groups, input.id, input.patch);
          const { watch, ...fields } = input.patch;
          // PATCH holds the rule's fields together: `kind` with exactly its own. A new command's first check only records.
          const patch = { ...fields, ...(watch === undefined ? {} : { watch: watch ? { command: watch } : null }) };
          await manager.update(input.id, input.revision, patch as Parameters<ScheduleManager["update"]>[2]);
        } else await manager.delete(input.id, input.revision);
        if (operation === "delete") {
          if (authorized()) http.body = { ok: true, id: input.id };
          return;
        }
        const task = await readBack(manager, input.id);
        if (authorized()) http.body = { ok: true, ...(task ? { task } : {}) };
      } catch (cause) {
        if (!authorized()) return;
        refuse(http, cause);
      }
    });
  }
}

/** The row as it is now, in the list's view shape: the manager returns none. A failed read only leaves it out. */
async function readBack(manager: ScheduleManager, id: string): Promise<ScheduledTask | undefined> {
  try {
    const row = (await manager.list()).find((item) => item.id === id);
    return row && projectTask(row);
  } catch (error) {
    log.warn("schedules.read_back_failed", { id, ...errorFields(error) });
    return undefined;
  }
}

/** Answers with the error's own status and registered code; anything else is an internal error, logged here. */
function refuse(http: { status: number; body: unknown }, cause: unknown): void {
  const { status, body } = toHttp(cause);
  if (status >= 500) log.warn("schedules.request_failed", { ...errorFields(cause) });
  http.status = status;
  http.body = { message: body.code };
}

/** A change as the page sends it; `patch` only for an update. */
async function changeOf(http: Parameters<typeof readAdminLoginBody>[0], operation: "update" | "delete"): Promise<z.output<typeof CHANGE>> {
  const body = await readAdminLoginBody(http, 16 * 1024).catch((cause: unknown) => {
    throw new AppError(SCHEDULE_ERRORS.invalid_schedule, { effect: "none", cause });
  });
  const { success, data, error } = CHANGE.safeParse(body);
  if (!success || (operation === "update") !== (data.patch !== undefined))
    throw new AppError(SCHEDULE_ERRORS.invalid_schedule, { effect: "none", cause: error });
  return data;
}

export function projectRun(run: ScheduleRun): ScheduleRun {
  const code = run.error?.code;
  const error = code && Object.hasOwn(runErrors, code) ? { code, message: runErrors[code] } : undefined;
  return {
    id: run.id,
    scheduleId: run.scheduleId,
    occurrenceAt: run.occurrenceAt,
    recordedAt: run.recordedAt,
    queuedAt: run.queuedAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    turnId: run.turnId,
    taskId: run.taskId,
    status: run.status,
    purpose: run.purpose,
    delivery: run.delivery,
    notified: run.notified,
    ...(error ? { error } : {}),
  };
}

/** A group's schedule is one of its members' work, and groups belong to the web chat: any other change is refused. */
export async function checkScheduleGroup(manager: ScheduleManager, groups: BotGroups, id: string, patch: SchedulePatch): Promise<void> {
  if (patch.groupId === undefined && patch.agent === undefined) return;
  const row = (await manager.list()).find((item) => item.id === id);
  const groupId = patch.groupId ?? row?.groupId;
  if (!row || !groupId) return;
  const agent = patch.agent ?? row.agent;
  const group = (await groups.list()).find((item) => item.id === groupId);
  if (!isOwnerChat(row.platform, row.type) || !group || !group.members.some((name) => name === agent))
    throw new AppError(SCHEDULE_ERRORS.invalid_schedule, { effect: "none" });
}

/** A row as Core keeps it, in the shape the console shows. */
export function projectTask(row: Awaited<ReturnType<ScheduleManager["list"]>>[number]): ScheduledTask {
  return {
    id: row.id,
    revision: row.revision,
    title: row.title,
    prompt: row.prompt,
    agent: row.agent ?? null,
    groupId: row.groupId ?? null,
    platform: row.platform,
    selfId: row.selfId,
    channelId: row.channelId,
    type: row.type,
    watch: row.watch ? { command: row.watch.command, checkedAt: row.watch.checkedAt, problem: row.watch.problem } : null,
    kind: row.kind,
    at: row.at ?? null,
    cron: row.cron ?? null,
    timeZone: row.timeZone,
    state: row.state,
    purpose: row.purpose ?? "task",
    delivery: row.delivery ?? "channel",
    nextRunAt: row.nextRunAt,
    ...(row.watching ? { watching: row.watching } : {}),
    ...(typeof row.createdAt === "string" ? { createdAt: row.createdAt } : {}),
    ...(typeof row.updatedAt === "string" ? { updatedAt: row.updatedAt } : {}),
    // Raw provider errors and future private table fields are not part of the UI response.
    lastResult: row.lastResult
      ? { occurrenceAt: row.lastResult.occurrenceAt, status: row.lastResult.status, finishedAt: row.lastResult.finishedAt, notified: row.lastResult.notified }
      : null,
  };
}
