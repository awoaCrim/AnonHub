import type { AgentMessage, AgentTool } from "@yesimbot/agent-runtime";
import { isOwnerChat, platformLabel, supportsHeartbeat } from "@yesimbot/contracts/platforms";
import { toToolResult, type ToolFailure } from "@yesimbot/foundation";
import { z } from "zod/v4";

import { HEARTBEAT_TARGETS, isRejection, reject, rejectionResult, type ScheduleToolRejection } from "./errors.js";
import type { BackgroundRunner, WatchShell } from "./scheduler.js";
import type { ScheduleStore, ScheduleScope } from "./store.js";
import { MAX_PROMPT_LENGTH } from "./time.js";
import type { Schedule, ScheduleCreateInput, ScheduleProjection, ScheduleRun, ScheduleUpdateInput, ScheduleWatch } from "./types.js";
import { MAX_WATCH_LENGTH, watched, watchReading } from "./watch.js";

const LIST_SCHEMA = z.strictObject({
  all: z.boolean().describe("true 列出本实例所有会话的计划，不只是当前会话").optional(),
  id: z.string().max(128).describe("看一个计划的完整内容和最近的执行记录").optional(),
  before: z.string().max(256).describe("执行记录翻到更早一页：上次返回的 nextCursor").optional(),
});

const DELETE_SCHEMA = z.strictObject({ ids: z.array(z.string().min(1).max(128)).min(1).describe("要删除的定时任务 ID，可以一次给多个") });

const AGENT_DESCRIPTION = "交给哪个 bot：写它的名字，到期时由它在后台执行（即 silent）。不填由你自己做。";

const DELIVERY_DESCRIPTION = "channel（默认）到期唤醒你，结果发到当前频道；silent 交给后台执行，不打扰任何人，有值得告诉对方的事才转给你。";

const WATCH_DESCRIPTION =
  "有变化才执行：一条命令，每次到期先由程序在做这件事的 bot 的电脑（没有绑定电脑时是云端沙箱）上运行它，输出和上次一样就到此为止，不叫醒模型；输出变了或命令开始报错才按 prompt 执行，并带上前后两次的输出。" +
  "命令只输出要关心的内容：用 jq、grep 等去掉时间、耗时这类每次都变的部分，条件也写在命令里（比如低于某个价格才输出）。保存时会先试运行一次，以那次的输出为起点。只配合 cron，间隔可以短到 1 分钟。";

/** What a group's schedule never chooses: its bot does it in the background and the group gets the result. */
const CONVERSATION_FIELDS = ["purpose", "delivery", "agent"];

type AgentLookup = NonNullable<BackgroundRunner["bot"]>;

type CreateToolInput = z.infer<ReturnType<typeof createSchema>>;

type UpdateToolInput = z.infer<ReturnType<typeof updateSchema>>;

type ListToolInput = z.infer<typeof LIST_SCHEMA>;

/** Where a schedule of another conversation lives; the current conversation's own need none. */
type ScheduleWhere = Pick<Schedule, "platform" | "type" | "channelId"> & { groupId?: string };

/** One schedule in full: what it does, its rule and where it runs. */
type ScheduleDetail = ScheduleProjection & ScheduleWhere & { prompt: string; at?: string; cron?: string; timeZone?: string };

/** A run as the model reads it: when, how it ended, whether it told anyone. */
type RunView = Pick<ScheduleRun, "occurrenceAt" | "status" | "notified" | "finishedAt" | "taskId"> & { error?: string };

/** The fields were updated but the state change that followed was refused. */
type PartialRejection = ToolFailure & { executionStatus: "partial"; changed: true; schedule: ScheduleProjection };

/** `watchOutput`: what the watch's trial run printed, which the next check is compared with. */
type MutationResult = (ScheduleProjection & { watchOutput?: string }) | ScheduleToolRejection | PartialRejection;

interface DeleteResult {
  deleted: { id: string; title: string }[];
  kept?: ({ id: string } & ToolFailure["error"])[];
}

export interface ScheduleToolDeps {
  readonly rearm?: () => Promise<void>;
  readonly agents?: AgentLookup;
  /** The console group's member at work, who does the schedules made there. */
  readonly member?: string;
  /** One of the owner's own conversations: its tools reach every conversation's plans, others only their own. */
  readonly everywhere?: boolean;
  /** Runs a watch's command; absent where the conversation may not run commands, and `watch` is then not offered. */
  readonly shell?: WatchShell;
}

/**
 * Builds the Schedule tools for an AgentPlugin runtime. `schedule_create` makes a plan in the captured conversation
 * only; the others reach its plans, and with `everywhere` any conversation's, changing each where it lives. In a group of the console (`scope.groupId`) the schedules made are the group's, and the member at work
 * (`member`) does them.
 */
export function createScheduleTools(scope: ScheduleScope, store: ScheduleStore, deps: ScheduleToolDeps = {}): AgentTool[] {
  return [createTool(scope, store, deps), listTool(scope, store, deps), updateTool(scope, store, deps), deleteTool(scope, store, deps)];
}

/** Runs a new watch once: it must work, and what it prints is where the watch starts from. */
async function tryWatch(shell: WatchShell | undefined, place: Parameters<WatchShell>[0], command: string): Promise<ScheduleWatch> {
  if (!shell) throw reject("schedule_watch_invalid", "commands are not available here");
  const reading = watchReading(await shell(place, command));
  if (reading.kind !== "ran") throw reject("schedule_watch_failed", reading.why);
  return watched({ command }, reading, new Date().toISOString());
}

/** Refuses a bot that does not exist; without a lookup none does. */
async function knownAgent(agents: AgentLookup | undefined, name: string | undefined): Promise<void> {
  if (name?.trim() && !(await agents?.(name.trim()))) throw reject("schedule_agent_invalid", "unknown agent");
}

/** Leaves out what this conversation cannot choose: a group none of the conversation's own fields, one without commands no `watch`. */
function forScope<T extends z.ZodRawShape>(scope: ScheduleScope, watches: boolean, shape: T): T {
  const left = [...(scope.groupId ? CONVERSATION_FIELDS : []), ...(watches ? [] : ["watch"])];
  return Object.fromEntries(Object.entries(shape).filter(([name]) => !left.includes(name))) as unknown as T;
}

/** Flat create input: title, prompt, and exactly one canonical rule form. */
function createSchema(scope: ScheduleScope, minInterval: number, timeZone: string, watches: boolean) {
  return z
    .strictObject(
      forScope(scope, watches, {
        title: z.string().min(1).max(120),
        prompt: z.string().min(1).max(MAX_PROMPT_LENGTH).describe("到期时要做的事"),
        purpose: purposeSchema(scope).optional(),
        delivery: z.enum(["channel", "silent"]).describe(DELIVERY_DESCRIPTION).optional(),
        agent: z.string().min(1).max(40).describe(AGENT_DESCRIPTION).optional(),
        at: z.iso.datetime({ offset: true }).describe("一次性执行的未来时刻，如 2030-01-01T08:00:00+08:00").optional(),
        cron: z.string().describe(`周期执行：五段式 cron（分 时 日 月 周），间隔至少 ${minInterval} 分钟；和 at 二选一`).optional(),
        watch: z.string().min(1).max(MAX_WATCH_LENGTH).describe(WATCH_DESCRIPTION).optional(),
        timeZone: z.string().describe(`cron 的时区（IANA 名称），不填是 ${timeZone}；按别处的日子算的事（比如国内网站的每日签到）填当地时区`).optional(),
      }),
    )
    .refine((input) => (input.at === undefined) !== (input.cron === undefined), { message: "at 与 cron 必须且只能提供一个" });
}

/** Flat update input: id plus optional title/prompt and at most one rule form. */
function updateSchema(scope: ScheduleScope, minInterval: number, watches: boolean) {
  return (
    z
      .strictObject(
        forScope(scope, watches, {
          id: z.string().max(128).describe("要更新的定时任务 ID"),
          title: z.string().min(1).max(120).describe("新标题").optional(),
          prompt: z.string().min(1).max(MAX_PROMPT_LENGTH).describe("新提示词").optional(),
          purpose: purposeSchema(scope).optional(),
          delivery: z
            .enum(["channel", "silent"])
            .describe("新的" + DELIVERY_DESCRIPTION)
            .optional(),
          agent: z
            .string()
            .max(40)
            .describe(AGENT_DESCRIPTION + "空字符串表示交还给你自己")
            .optional(),
          // An empty string is a field left as it is: models send back schedule_list's record with `at: ""` or `cron: ""`.
          at: z
            .union([z.literal(""), z.iso.datetime({ offset: true })])
            .describe("新的一次性执行时刻（RFC 3339，需在未来）；不改规则时不填")
            .optional(),
          cron: z.string().describe(`新的五段式 cron 表达式（最小间隔 ${minInterval} 分钟），按计划原来的时区；不改规则时不填`).optional(),
          timeZone: z.string().describe("换成这个时区（IANA 名称）；不换时不填").optional(),
          watch: z.string().max(MAX_WATCH_LENGTH).describe("新的检查命令，含义同 schedule_create 的 watch；空字符串去掉它").optional(),
          state: z.enum(["enabled", "paused", "cancelled"]).describe("目标状态：enabled 恢复已暂停的任务，paused 暂停，cancelled 取消（不可逆）").optional(),
        }),
      )
      // Rule replacement is optional, but at most one of at/cron may be present.
      .refine((input) => !input.at || !input.cron, { message: "at 与 cron 至多提供一个" })
  );
}

function purposeSchema(scope: ScheduleScope) {
  const heartbeat = supportsHeartbeat(scope.platform, scope.type);
  return z
    .enum(heartbeat ? (["task", "heartbeat"] as const) : (["task"] as const))
    .describe(
      heartbeat
        ? `task 为普通任务；heartbeat 为当前${heartbeatLabel(scope)}的定时心跳：替对方照看 pin 清单里的事，有对方需要知道的才说。只能配合 cron 使用，例如每半小时 */30 * * * *。`
        : `当前会话仅支持 task 普通任务。心跳须先明确接收目标，再到${HEARTBEAT_TARGETS}中创建；此工具不能指定其他会话。`,
    );
}

function heartbeatLabel(scope: ScheduleScope): string {
  return isOwnerChat(scope.platform, scope.type) ? "网页私聊" : `${platformLabel(scope.platform)} 会话`;
}

function where(schedule: Schedule): ScheduleWhere {
  return { platform: schedule.platform, type: schedule.type, channelId: schedule.channelId, ...(schedule.groupId ? { groupId: schedule.groupId } : {}) };
}

function toDetail(schedule: Schedule): ScheduleDetail {
  return {
    ...toProjection(schedule),
    ...where(schedule),
    prompt: schedule.prompt,
    ...(schedule.kind === "once" ? { at: schedule.at } : { cron: schedule.cron, timeZone: schedule.timeZone }),
  };
}

function toRunView(run: ScheduleRun): RunView {
  return {
    occurrenceAt: run.occurrenceAt,
    status: run.status,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    ...(run.notified !== undefined ? { notified: run.notified } : {}),
    ...(run.taskId ? { taskId: run.taskId } : {}),
    ...(run.error ? { error: run.error.message } : {}),
  };
}

function toProjection(schedule: Schedule): ScheduleProjection {
  return {
    id: schedule.id,
    title: schedule.title,
    ...(schedule.purpose === "heartbeat" ? { purpose: "heartbeat" as const } : {}),
    delivery: schedule.delivery,
    kind: schedule.kind,
    state: schedule.state,
    nextRunAt: schedule.nextRunAt,
    lastResult: schedule.lastResult,
    ...(schedule.failuresInARow ? { failuresInARow: schedule.failuresInARow } : {}),
    ...(schedule.agent ? { agent: schedule.agent } : {}),
    ...(schedule.watch ? { watch: withoutOutput(schedule.watch) } : {}),
  };
}

function withoutOutput({ output: _output, ...watch }: ScheduleWatch): Omit<ScheduleWatch, "output"> {
  return watch;
}

async function mutateSchedule(change: () => Promise<Schedule>, rearm: (() => Promise<void>) | undefined): Promise<MutationResult> {
  let schedule: Schedule;
  try {
    schedule = await change();
  } catch (cause) {
    if (!isRejection(cause)) throw cause;
    return rejectionResult(cause);
  }
  // A failure here follows a database write. Keep it outside the pre-write rejection boundary.
  await rearm?.();
  return toProjection(schedule);
}

function createTool(scope: ScheduleScope, store: ScheduleStore, deps: ScheduleToolDeps): AgentTool<CreateToolInput, MutationResult> {
  const { rearm, agents, member, shell } = deps;
  return {
    name: "schedule_create",
    description: scope.groupId
      ? "在当前群聊创建定时任务：到期时由你在后台执行，结果发到这个群里。"
      : (supportsHeartbeat(scope.platform, scope.type)
          ? `在当前${heartbeatLabel(scope)}创建定时任务，或 purpose=heartbeat 创建本会话的心跳。`
          : `在当前会话创建普通定时任务。当前会话不支持心跳；请先明确目标，再到${HEARTBEAT_TARGETS}中创建心跳，此工具不能指定其他会话。`) +
        "cron + silent 也适合替对方盯着以后才见分晓或可能变化的事：prompt 写清查什么、怎样算有变化。" +
        (shell ? "能用一条命令查出来的，用 watch 去查，没变化就不必叫醒模型。" : ""),
    inputSchema: createSchema(scope, store.limits.minCronIntervalMinutes, store.timeZone, shell !== undefined),
    execute: async (input, execution) => {
      const agent = member ?? input.agent;
      const { title, prompt, delivery, purpose, timeZone } = input;
      const createInput: ScheduleCreateInput = {
        ...{ title, prompt, agent, delivery, purpose, timeZone },
        ...(input.at !== undefined ? { kind: "once", at: input.at } : { kind: "cron", cron: input.cron! }),
      };
      let watch: ScheduleWatch | undefined;
      const result = await mutateSchedule(async () => {
        await knownAgent(agents, agent);
        if (input.watch !== undefined) watch = await tryWatch(shell, { ...scope, agent }, input.watch);
        return store.create(scope, { ...createInput, ...(watch ? { watch } : {}) }, requesters(execution?.messages ?? []));
      }, rearm);
      return "id" in result && watch ? { ...result, watchOutput: watch.output } : result;
    },
  };
}

function listTool(
  scope: ScheduleScope,
  store: ScheduleStore,
  { everywhere }: ScheduleToolDeps,
): AgentTool<
  ListToolInput,
  | ScheduleProjection[]
  | Array<ScheduleProjection & ScheduleWhere>
  | { schedule: ScheduleDetail; runs: RunView[]; nextCursor: string | null }
  | ScheduleToolRejection
> {
  return {
    name: "schedule_list",
    description:
      `列出当前会话的全部计划（普通定时任务和心跳）；${everywhere ? "all=true 列出本实例所有会话的，带上所在会话；" : ""}带 id 看一个计划的完整内容和最近的执行记录。` +
      "查询是否开启心跳时以 purpose=heartbeat 和 state=enabled 判断，不能只看标题。lastResult 只说明那一轮是否结束、有没有发出消息，不代表外部操作成功；completed 且 notified=false 是那一轮自己选择不发，不是故障；undelivered 才是发了没送达。failed 的 error 里是那一轮没完成的原因，failuresInARow 是最近连续失败的次数。",
    inputSchema: everywhere ? LIST_SCHEMA : LIST_SCHEMA.omit({ all: true }),
    execute: async ({ all, id, before }) => {
      if (id === undefined) {
        if (!all) return (await store.list(scope)).map(toProjection);
        // Soonest first, the ones that will not run again last.
        const due = (row: Schedule) => (row.nextRunAt ? Date.parse(row.nextRunAt) : Infinity);
        return (await store.listAll()).sort((a, b) => due(a) - due(b)).map((row) => ({ ...toProjection(row), ...where(row) }));
      }
      try {
        const { schedule } = await store.find(id, everywhere ? undefined : scope);
        const runs = await store.listRunsManaged(id, before);
        return { schedule: toDetail(schedule), runs: runs.runs.map(toRunView), nextCursor: runs.nextCursor };
      } catch (cause) {
        if (!isRejection(cause)) throw cause;
        return rejectionResult(cause);
      }
    },
  };
}

function updateTool(scope: ScheduleScope, store: ScheduleStore, deps: ScheduleToolDeps): AgentTool<UpdateToolInput, MutationResult> {
  const { rearm, agents, shell, everywhere } = deps;
  return {
    name: "schedule_update",
    description:
      "更新一个定时任务或心跳（id 取自 schedule_list）的标题、提示词、输出方式、执行规则或状态，没填的不变。标题和提示词是用户定的，用户要求时才改。" +
      "state 可以和其他字段一起给：enabled 恢复，paused 暂停，cancelled 取消且不可恢复，确定不要了才用。",
    inputSchema: updateSchema(scope, store.limits.minCronIntervalMinutes, shell !== undefined),
    execute: async ({ id, title, prompt, agent, delivery, purpose, at, cron, timeZone, watch, state }) => {
      let patch: ScheduleUpdateInput = {};
      if (at) patch = { kind: "once", at };
      else if (cron) patch = { kind: "cron", cron };
      if (timeZone !== undefined) patch = { ...patch, timeZone };
      if (title !== undefined) patch = { ...patch, title };
      if (prompt !== undefined) patch = { ...patch, prompt };
      if (purpose !== undefined) patch = { ...patch, purpose };
      if (delivery !== undefined) patch = { ...patch, delivery };
      if (agent !== undefined) patch = { ...patch, agent };
      let target: ScheduleScope;
      try {
        await knownAgent(agents, agent);
        const found = await store.find(id, everywhere ? undefined : scope);
        target = found.scope;
        if (watch === "") patch = { ...patch, watch: null };
        else if (watch !== undefined) patch = { ...patch, watch: await tryWatch(shell, { ...target, agent: agent ?? found.schedule.agent }, watch) };
      } catch (cause) {
        if (!isRejection(cause)) throw cause;
        return rejectionResult(cause);
      }
      const fields = Object.keys(patch).length > 0;
      if (state === undefined) return mutateSchedule(() => store.update(target, id, patch), rearm);
      let schedule: Schedule | undefined;
      try {
        if (fields) schedule = await store.update(target, id, patch);
        if (schedule?.state !== state) {
          schedule = state === "enabled" ? await store.resume(target, id) : state === "paused" ? await store.pause(target, id) : await store.cancel(target, id);
        }
      } catch (cause) {
        if (!isRejection(cause)) throw cause;
        if (!schedule) return rejectionResult(cause);
        // The fields are already written: say so, and keep the schedule armed as it now stands.
        await rearm?.();
        return { ...toToolResult(cause), executionStatus: "partial", changed: true, schedule: toProjection(schedule) };
      }
      await rearm?.();
      return toProjection(schedule);
    },
  };
}

function deleteTool(scope: ScheduleScope, store: ScheduleStore, { everywhere }: ScheduleToolDeps): AgentTool<z.infer<typeof DELETE_SCHEMA>, DeleteResult> {
  return {
    name: "schedule_delete",
    description: "删除已完成或已取消的定时任务和心跳（id 取自 schedule_list），连同执行记录，不可恢复。用户要求删除或清理时才用。没删的在 kept 里，带原因。",
    inputSchema: DELETE_SCHEMA,
    execute: async ({ ids }) => {
      const { deleted, kept } = await store.deleteOver(ids, everywhere ? undefined : scope);
      return {
        deleted: deleted.map(({ id, title }) => ({ id, title })),
        ...(kept.length ? { kept: kept.map(({ id, cause }) => ({ id, ...toToolResult(cause).error })) } : {}),
      };
    },
  };
}

/** The senders of the turn's chat messages: who asks for the schedule. An event turn has none. */
function requesters(messages: readonly AgentMessage[]): string[] {
  const users = new Set<string>();
  for (const message of messages) {
    if (message.role !== "custom" || message.type !== "yesimbot.message") continue;
    const data = message.data as { user?: { id?: unknown }; whisper?: unknown } | undefined;
    if (data?.whisper || typeof data?.user?.id !== "string" || !data.user.id) continue;
    users.add(data.user.id);
  }
  return [...users];
}
