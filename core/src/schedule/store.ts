import { platformDefinition, supportsHeartbeat } from "@yesimbot/contracts/platforms";
import { AppError, contentHash, newId, type Clock } from "@yesimbot/foundation";

import type { ChannelContext } from "../channels/index.js";
import { reject } from "./errors.js";
import { activeRun, failuresInARow, newRun, retainRuns, runError, runSnapshot, type ScheduleRunReason } from "./run-history.js";
import {
  MAX_AGENT_LENGTH,
  MAX_PROMPT_LENGTH,
  MAX_TITLE_LENGTH,
  nextRunAt,
  REPLAY_GRACE_MS,
  validateCreate,
  validateRule,
  type ScheduleLimits,
  type ScheduleRule,
  type ScheduleRuleShape,
} from "./time.js";
import type {
  Schedule,
  ScheduleCreateInput,
  ScheduleDelivery,
  ScheduleLastResult,
  ScheduleRow,
  ScheduleRunsSnapshot,
  ScheduleState,
  ScheduleWatch,
  ManagedScheduleUpdate,
  ScheduleUpdateInput,
} from "./types.js";
import { MAX_WATCH_LENGTH } from "./watch.js";

/** A conversation, or with `groupId` one group of the console there: each has schedules of its own. */
export type ScheduleScope = ChannelContext & { readonly selfId: string; readonly channelId: string; readonly groupId?: string };

/** Equality filter over row columns; `sqliteScheduleTable` turns it into SQL. */
export type ScheduleQuery = Partial<Pick<ScheduleRow, "id" | "type" | "platform" | "selfId" | "channelId" | "groupId" | "state">>;

/** The one table the Store reads and writes; `sqliteScheduleTable` implements it. */
export interface ScheduleTable {
  get(query: ScheduleQuery): Promise<ScheduleRow[]>;
  create(row: ScheduleRow): Promise<void>;
  set(query: ScheduleQuery, patch: Partial<ScheduleRow>): Promise<void>;
  remove(query: ScheduleQuery): Promise<void>;
}

/** What startup repair did to one row, for the scheduler's log. */
export interface ScheduleRecovery {
  id: string;
  title: string;
  occurrenceAt: string;
  status: "missed" | "interrupted" | "replay";
}

/**
 * Single-table, channel-scoped Schedule persistence. Every mutation waits for the one before, so management, recovery
 * and turn callbacks cannot overwrite each other's writes. Reads wait too.
 */
export class ScheduleStore {
  private tail: Promise<void> = Promise.resolve();

  public constructor(
    private readonly table: ScheduleTable,
    private readonly clock: Clock,
    public limits: ScheduleLimits,
  ) {}

  /** The zone a cron made without one is read in. */
  public get timeZone(): string {
    return this.clock.timeZone;
  }

  /** `requesters`: the senders of the turn that sets it up, whom its runs act for. */
  public create(scope: ScheduleScope, input: ScheduleCreateInput, requesters: readonly string[] = []): Promise<Schedule> {
    return this.mutate(async () => {
      const now = this.now();
      const timeZone = input.timeZone ?? this.clock.timeZone;
      const watch = input.watch ?? null;
      const rule = validateCreate(input, now, this.minInterval(watch), timeZone);
      validatePurpose(input.purpose, scope.platform, scope.type, input.kind);
      validateWatch(watch, input.purpose, input.kind);
      validateGroup(scope.groupId, agentOf(input.agent, null), input.purpose);
      await this.assertEnabledCapacity(scope);
      const row: ScheduleRow = {
        id: newId(),
        type: scope.type,
        platform: scope.platform,
        selfId: scope.selfId,
        channelId: scope.channelId,
        userId: scope.type === "direct" ? (directUserId(scope.platform, scope.channelId, scope.userId) ?? null) : null,
        title: input.title,
        prompt: input.prompt,
        agent: agentOf(input.agent, null),
        groupId: scope.groupId ?? null,
        purpose: input.purpose ?? "task",
        delivery: deliveryOf(input.delivery, agentOf(input.agent, null), "channel"),
        kind: rule.kind,
        at: rule.kind === "once" ? rule.at : null,
        cron: rule.kind === "cron" ? rule.cron : null,
        timeZone,
        state: "enabled",
        nextRunAt: nextRunAt(rule, now),
        lastResult: null,
        runs: [],
        requesters: requesters.length ? [...requesters] : null,
        watch,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      await this.table.create(row);
      return toSchedule(row);
    });
  }

  public list(scope: ScheduleScope): Promise<Schedule[]> {
    return this.mutate(async () => {
      const rows = await this.table.get(scopeQuery(scope));
      return rows.map(toSchedule).sort(compareByNextRun);
    });
  }

  public update(scope: ScheduleScope, id: string, input: ScheduleUpdateInput): Promise<Schedule> {
    return this.mutate(async () => this.updateRow(await this.fetchRow(scope, id), input));
  }

  /** A schedule by ID, with the conversation it belongs to: any conversation's, or only one of `within`. */
  public find(id: string, within?: ScheduleScope): Promise<{ schedule: Schedule; scope: ScheduleScope }> {
    return this.mutate(async () => {
      const row = (await this.table.get({ ...(within ? scopeQuery(within) : {}), id }))[0];
      if (!row) throw reject("schedule_not_found", `schedule ${id} not found`);
      const scope = {
        type: row.type,
        platform: row.platform,
        selfId: row.selfId,
        channelId: row.channelId,
        ...(row.userId ? { userId: row.userId } : {}),
        ...(row.groupId ? { groupId: row.groupId } : {}),
      } as ScheduleScope;
      return { schedule: toSchedule(row), scope };
    });
  }

  /** Every conversation's schedules, with the revision the console's pages edit against. */
  public listAll(): Promise<Array<Schedule & { revision: string }>> {
    return this.mutate(async () =>
      (await this.table.get({})).map((row) => {
        const task = toSchedule(row);
        return { ...task, revision: scheduleRevision(task) };
      }),
    );
  }

  public updateManaged(id: string, revision: string, input: ManagedScheduleUpdate): Promise<void> {
    return this.mutate(async () => {
      const { state, ...fields } = input;
      let row = await this.managedRow(id, revision);
      if (Object.keys(fields).length) {
        await this.updateRow(row, fields as Omit<ManagedScheduleUpdate, "state">);
        row = (await this.table.get({ id }))[0] ?? row;
      }
      if (state === "paused") await this.pauseRow(row);
      else if (state === "enabled") await this.resumeRow(row);
    });
  }

  /** Exact conversation-scoped history; a foreign schedule ID never widens that scope. */
  public listRuns(scope: ScheduleScope, id: string, before?: string): Promise<ScheduleRunsSnapshot> {
    return this.mutate(async () => runSnapshot(await this.fetchRow(scope, id), before));
  }

  /** Any schedule's run history by ID, like find. */
  public listRunsManaged(id: string, before?: string): Promise<ScheduleRunsSnapshot> {
    return this.mutate(async () => {
      const row = (await this.table.get({ id }))[0];
      if (!row) throw new AppError("schedule_not_found", { effect: "none" });
      return runSnapshot(row, before);
    });
  }

  /**
   * Deletes the schedules that will not run again, with their run history: completed or cancelled, and no run under way
   * (a once schedule is completed as soon as its run starts). The others stay, each with why. With `within`, only that
   * conversation's are there.
   */
  public deleteOver(ids: readonly string[], within?: ScheduleScope): Promise<{ deleted: Schedule[]; kept: { id: string; cause: AppError }[] }> {
    return this.mutate(async () => {
      const deleted: Schedule[] = [];
      const kept: { id: string; cause: AppError }[] = [];
      for (const id of new Set(ids)) {
        const row = (await this.table.get({ ...(within ? scopeQuery(within) : {}), id }))[0];
        if (!row) kept.push({ id, cause: reject("schedule_not_found", `schedule ${id} not found`) });
        else if ((row.state !== "completed" && row.state !== "cancelled") || row.lastResult?.status === "submitting")
          kept.push({ id, cause: reject("schedule_not_over", `schedule ${id} is ${row.state}, last run ${row.lastResult?.status ?? "none"}`) });
        else {
          await this.table.remove({ id });
          deleted.push(toSchedule(row));
        }
      }
      return { deleted, kept };
    });
  }

  public deleteManaged(id: string, revision: string): Promise<void> {
    return this.mutate(async () => {
      await this.managedRow(id, revision);
      await this.table.remove({ id });
    });
  }

  private async managedRow(id: string, revision: string): Promise<ScheduleRow> {
    const row = (await this.table.get({ id }))[0];
    if (!row) throw new AppError("schedule_not_found", { effect: "none" });
    if (scheduleRevision(toSchedule(row)) !== revision) throw new AppError("schedule_changed", { effect: "none" });
    return row;
  }

  private async updateRow(row: ScheduleRow, input: Omit<ManagedScheduleUpdate, "state">): Promise<Schedule> {
    const ruleChanged = input.kind !== undefined || input.at !== undefined || input.cron !== undefined || input.timeZone !== undefined;
    if (ruleChanged && (row.state === "cancelled" || row.state === "completed")) {
      throw reject("invalid_schedule_state", `schedule ${row.id} cannot change its rule`);
    }
    const purpose = input.purpose ?? row.purpose ?? "task";
    const title = input.title ?? row.title;
    const prompt = input.prompt ?? row.prompt;
    const agent = agentOf(input.agent, row.agent ?? null);
    const delivery = deliveryOf(input.delivery, agent, row.delivery ?? "channel");
    const groupId = input.groupId === undefined ? (row.groupId ?? null) : input.groupId.trim() || null;
    if (!title.trim()) throw reject("invalid_schedule", "title must not be empty");
    if (!prompt.trim()) throw reject("invalid_schedule", "prompt must not be empty");
    if (delivery !== "channel" && delivery !== "silent") throw reject("invalid_schedule", "invalid delivery");
    if (title.length > MAX_TITLE_LENGTH) {
      throw reject("invalid_schedule", `title must not exceed ${MAX_TITLE_LENGTH} characters`);
    }
    if (prompt.length > MAX_PROMPT_LENGTH) {
      throw reject("invalid_schedule", `prompt must not exceed ${MAX_PROMPT_LENGTH} characters`);
    }
    // Another bot may work on another computer: what the command printed there says nothing here.
    const current = row.watch && agent !== (row.agent ?? null) ? { command: row.watch.command } : (row.watch ?? null);
    const watch = input.watch === undefined ? current : input.watch;
    const now = this.now();
    let kind: "once" | "cron" = row.kind;
    let at: string | null = row.at;
    let cron: string | null = row.cron;
    let next: string | null = row.nextRunAt;
    const timeZone = input.timeZone ?? row.timeZone;
    // Without its watch a plan runs its model each time, so its interval counts again.
    if (ruleChanged || (row.watch && !watch && row.kind === "cron")) {
      const shape: ScheduleRuleShape =
        input.at !== undefined
          ? { kind: input.kind ?? row.kind, at: input.at }
          : input.cron !== undefined
            ? { kind: input.kind ?? row.kind, cron: input.cron }
            : { kind: input.kind ?? row.kind, at: row.at ?? undefined, cron: row.cron ?? undefined };
      const rule = validateRule(shape, now, this.minInterval(watch), timeZone);
      kind = rule.kind;
      at = rule.kind === "once" ? rule.at : null;
      cron = rule.kind === "cron" ? rule.cron : null;
      if (row.state === "enabled") next = nextRunAt(rule, now);
    }
    validatePurpose(purpose, row.platform, row.type, kind);
    validateGroup(groupId, agent, purpose);
    validateWatch(watch, purpose, kind);
    const patch = { purpose, title, prompt, agent, groupId, delivery, kind, at, cron, timeZone, watch, nextRunAt: next, updatedAt: this.now().toISOString() };
    await this.table.set({ id: row.id }, patch);
    return toSchedule({ ...row, ...patch });
  }

  public pause(scope: ScheduleScope, id: string): Promise<Schedule> {
    return this.mutate(async () => this.pauseRow(await this.fetchRow(scope, id)));
  }

  public resume(scope: ScheduleScope, id: string): Promise<Schedule> {
    return this.mutate(async () => this.resumeRow(await this.fetchRow(scope, id)));
  }

  private async pauseRow(row: ScheduleRow): Promise<Schedule> {
    if (row.state !== "enabled") throw reject("invalid_schedule_state", `schedule ${row.id} is not enabled`);
    const updatedAt = this.now().toISOString();
    await this.table.set({ id: row.id }, { state: "paused", nextRunAt: null, updatedAt });
    return toSchedule({ ...row, state: "paused", nextRunAt: null, updatedAt });
  }

  private async resumeRow(row: ScheduleRow): Promise<Schedule> {
    if (row.state !== "paused") throw reject("invalid_schedule_state", `schedule ${row.id} is not paused`);
    await this.assertEnabledCapacity({
      type: row.type,
      platform: row.platform,
      selfId: row.selfId,
      channelId: row.channelId,
      groupId: row.groupId ?? undefined,
    } as ScheduleScope);
    const now = this.now();
    const rule = ruleOfRow(row);
    if (rule.kind === "once" && Date.parse(rule.at) <= now.getTime()) {
      throw reject("invalid_schedule_state", `schedule ${row.id} has no future occurrence`);
    }
    const next = nextRunAt(rule, now);
    const updatedAt = this.now().toISOString();
    await this.table.set({ id: row.id }, { state: "enabled", nextRunAt: next, updatedAt });
    return toSchedule({ ...row, state: "enabled", nextRunAt: next, updatedAt });
  }

  public cancel(scope: ScheduleScope, id: string): Promise<Schedule> {
    return this.mutate(async () => {
      const row = await this.fetchRow(scope, id);
      if (row.state !== "enabled" && row.state !== "paused") {
        throw reject("invalid_schedule_state", `schedule ${id} cannot be cancelled`);
      }
      const updatedAt = this.now().toISOString();
      await this.table.set({ ...scopeQuery(scope), id }, { state: "cancelled", nextRunAt: null, updatedAt });
      return toSchedule({ ...row, state: "cancelled", nextRunAt: null, updatedAt });
    });
  }

  /** Enabled rows across every channel, earliest next run first. */
  public listEnabled(): Promise<Schedule[]> {
    return this.mutate(async () => {
      const rows = await this.table.get({ state: "enabled" });
      return rows.map(toSchedule).sort(compareByNextRun);
    });
  }

  /**
   * Durably claims the due occurrence `occurrenceAt` of `id`: the row must
   * still be enabled with a matching `nextRunAt`. The claim writes the
   * `submitting` latest result and advances the rule before returning the
   * claimed row — a once schedule is completed, a cron schedule moves to its
   * next occurrence. Returns null when the occurrence is not claimable, so
   * duplicate wakes can never claim the same occurrence twice.
   */
  public claim(id: string, occurrenceAt: string): Promise<Schedule | null> {
    return this.mutate(async () => {
      const rows = await this.table.get({ id });
      const row = rows[0];
      if (!row || row.state !== "enabled" || row.nextRunAt !== occurrenceAt) return null;
      const now = this.now();
      const rule = ruleOfRow(row);
      const state: ScheduleState = rule.kind === "once" ? "completed" : "enabled";
      const next = rule.kind === "once" ? null : nextRunAt(rule, now);
      if ((row.purpose === "heartbeat" || row.delivery === "silent") && row.lastResult?.status === "submitting") {
        // Keep the running check's receipt; do not overwrite it or queue another check. A silent schedule runs in the
        // background, beside its conversation rather than in its queue, so it never overlaps itself either.
        const skipped = {
          ...newRun(row, occurrenceAt, now.toISOString(), false),
          status: "missed" as const,
          finishedAt: now.toISOString(),
          error: runError("previous_running"),
        };
        await this.table.set({ id }, { nextRunAt: next, runs: retainRuns([...(row.runs ?? []), skipped]) });
        return null;
      }
      return this.beginRun(row, occurrenceAt, { state, nextRunAt: next });
    });
  }

  /** Takes a watch's due check: moves it to its next time and leaves no run. Null while its task is still going. */
  public takeCheck(id: string, occurrenceAt: string): Promise<Schedule | null> {
    return this.mutate(async () => {
      const row = (await this.table.get({ id }))[0];
      if (!row?.watch || row.state !== "enabled" || row.nextRunAt !== occurrenceAt) return null;
      const next = nextRunAt(ruleOfRow(row), this.now());
      await this.table.set({ id }, { nextRunAt: next });
      return row.lastResult?.status === "submitting" ? null : toSchedule({ ...row, nextRunAt: next });
    });
  }

  /** A check found something new: its task starts, recorded as the run of that occurrence. Null when the plan changed meanwhile. */
  public startWatched(id: string, occurrenceAt: string, command: string): Promise<Schedule | null> {
    return this.mutate(async () => {
      const row = (await this.table.get({ id }))[0];
      if (row?.watch?.command !== command || row.state !== "enabled" || row.lastResult?.status === "submitting") return null;
      return this.beginRun(row, occurrenceAt);
    });
  }

  /** The account holder has a plan done now: a run of its own, which moves neither its next time nor its state. */
  public startNow(id: string, occurrenceAt: string): Promise<Schedule> {
    return this.mutate(async () => {
      const row = (await this.table.get({ id }))[0];
      if (!row) throw reject("schedule_not_found", `schedule ${id} not found`);
      if (row.state === "cancelled") throw reject("invalid_schedule_state", `schedule ${id} is cancelled`);
      if (row.lastResult?.status === "submitting") throw reject("schedule_running", `schedule ${id} is running`);
      return this.beginRun(row, occurrenceAt);
    });
  }

  /** Writes the receipt of a run that starts now, with what else of the row changes. */
  private async beginRun(row: ScheduleRow, occurrenceAt: string, patch: Partial<Pick<ScheduleRow, "state" | "nextRunAt">> = {}): Promise<Schedule> {
    const updatedAt = this.now().toISOString();
    const lastResult: ScheduleLastResult = { occurrenceAt, status: "submitting" };
    const runs = retainRuns([...(row.runs ?? []), newRun(row, occurrenceAt, updatedAt)]);
    await this.table.set({ id: row.id }, { ...patch, lastResult, runs, updatedAt });
    return toSchedule({ ...row, ...patch, lastResult, updatedAt });
  }

  /** Where a watch stands after a check, unless its command was changed meanwhile. */
  public keepWatch(id: string, watch: ScheduleWatch): Promise<void> {
    return this.mutate(async () => {
      const row = (await this.table.get({ id }))[0];
      if (row?.watch?.command === watch.command) await this.table.set({ id }, { watch });
    });
  }

  /** Moves a heartbeat that came due in quiet hours to its first occurrence from `resume` on; it leaves no run. */
  public postpone(id: string, occurrenceAt: string, resume: number): Promise<void> {
    return this.mutate(async () => {
      const row = (await this.table.get({ id }))[0];
      if (!row || row.state !== "enabled" || row.nextRunAt !== occurrenceAt) return;
      await this.table.set({ id }, { nextRunAt: nextRunAt(ruleOfRow(row), new Date(resume - 1)) });
    });
  }

  /** The quiet hours changed: heartbeats waiting for the old ones to end come due by their own rule again. */
  public reviseHeartbeats(): Promise<void> {
    return this.mutate(async () => {
      const now = this.now();
      for (const row of await this.table.get({ state: "enabled" }))
        if (row.purpose === "heartbeat" && row.nextRunAt !== null && Date.parse(row.nextRunAt) > now.getTime())
          await this.table.set({ id: row.id }, { nextRunAt: nextRunAt(ruleOfRow(row), now) });
    });
  }

  /** Core's actual turn.start (or a silent schedule's task start), never inferred from successful admission or queueing. */
  public started(id: string, occurrenceAt: string, turn: { turnId: string; startedAt: string } | { taskId: string; startedAt: string }): Promise<void> {
    return this.mutate(async () => {
      const row = (await this.table.get({ id }))[0];
      if (!row) return;
      const run = row.runs?.find((run) => run.occurrenceAt === occurrenceAt && activeRun(run));
      if (!run || run.startedAt) return;
      const runs = row.runs!.map((candidate) => (candidate.id === run.id ? { ...candidate, status: "running" as const, ...turn } : candidate));
      await this.table.set({ id }, { runs });
    });
  }

  /** The background task of this schedule's latest run that had one: the run a new one carries on from. */
  public latestTaskId(id: string): Promise<string | undefined> {
    return this.mutate(async () => {
      const runs = (await this.table.get({ id }))[0]?.runs ?? [];
      return [...runs].sort((a, b) => b.sequence - a.sequence).find((run) => run.taskId)?.taskId;
    });
  }

  /**
   * Finalizes the matching in-flight receipt, even if a newer occurrence was
   * claimed meanwhile. The latest summary is updated only for its own
   * occurrence, so a late finish cannot overwrite a newer claim. `status` is
   * the durable outcome of the turn (see
   * `ScheduleLastResult`), or `missed` when no concurrent trigger slot was
   * available.
   */
  public finish(
    id: string,
    occurrenceAt: string,
    status: Exclude<ScheduleLastResult["status"], "submitting">,
    error?: { name: string; message: string },
    notified?: boolean,
    reason?: ScheduleRunReason,
    detail?: string,
  ): Promise<Schedule | null> {
    return this.mutate(async () => {
      const rows = await this.table.get({ id });
      const row = rows[0];
      if (!row) return null;
      const result = row.lastResult;
      const latest = result?.status === "submitting" && result.occurrenceAt === occurrenceAt;
      const run = row.runs?.find((run) => run.occurrenceAt === occurrenceAt && activeRun(run));
      if (!latest && !run) return null;
      const now = this.now();
      const updatedAt = now.toISOString();
      const lastResult: ScheduleLastResult | null = latest ? { ...result, status, finishedAt: updatedAt } : row.lastResult;
      if (latest && lastResult) {
        if (error !== undefined) lastResult.error = error;
        if (notified !== undefined) lastResult.notified = notified;
      }
      const runs = retainRuns(
        (row.runs ?? []).map((candidate) =>
          candidate.id === run?.id
            ? {
                ...candidate,
                status,
                ...(status !== "accepted" ? { finishedAt: updatedAt } : {}),
                ...(notified !== undefined ? { notified } : {}),
                ...(reason ? { error: runError(reason, detail) } : {}),
              }
            : candidate,
        ),
      );
      // Older overlapping turns keep their own receipt without replacing the latest summary.
      await this.table.set({ id }, { ...(latest ? { lastResult, updatedAt } : {}), runs });
      return toSchedule({ ...row, lastResult, ...(latest ? { updatedAt } : {}) });
    });
  }

  /**
   * Startup repair for every persisted row. In-flight receipts belong to a
   * process that is gone: they become `interrupted` and are never resubmitted. Of the
   * occurrences that came due while the bot was down, one
   * at most `REPLAY_GRACE_MS` late stays as the next run, so the scheduler runs
   * it once right after start; older ones become one `missed` result: a once
   * schedule is completed, a cron schedule advances to its first future
   * occurrence.
   */
  public recover(now: Date): Promise<ScheduleRecovery[]> {
    return this.mutate(async () => {
      const rows = await this.table.get({});
      const nowMs = now.getTime();
      const updatedAt = now.toISOString();
      const repairs: ScheduleRecovery[] = [];
      for (const row of rows) {
        const interrupted = (row.runs ?? []).filter(activeRun);
        const interruptedIds = new Set(interrupted.map((run) => run.id));
        const recoveredRuns = retainRuns(
          (row.runs ?? []).map((run) =>
            interruptedIds.has(run.id) ? { ...run, status: "interrupted" as const, finishedAt: updatedAt, error: runError("process_interrupted") } : run,
          ),
        );
        const runPatch: Partial<ScheduleRow> = interrupted.length ? { runs: recoveredRuns } : {};
        for (const run of interrupted) {
          repairs.push({ id: row.id, title: row.title, occurrenceAt: run.occurrenceAt, status: "interrupted" });
        }
        const result = row.lastResult;
        const overdue = row.state === "enabled" && row.nextRunAt !== null && Date.parse(row.nextRunAt) < nowMs;
        // A late occurrence still runs: the one occurrence inside the grace window, if any.
        const replay = overdue ? graceOccurrence(row, nowMs) : undefined;
        if (result?.status === "submitting") {
          const lastResult: ScheduleLastResult = { ...result, status: "interrupted", finishedAt: updatedAt };
          if (!interrupted.some((run) => run.occurrenceAt === result.occurrenceAt)) {
            repairs.push({ id: row.id, title: row.title, occurrenceAt: result.occurrenceAt, status: "interrupted" });
          }
          if (overdue) {
            await this.table.set({ id: row.id }, { ...runPatch, nextRunAt: replay ?? nextRunAt(ruleOfRow(row), now), lastResult, updatedAt });
            if (replay) repairs.push({ id: row.id, title: row.title, occurrenceAt: replay, status: "replay" });
          } else {
            await this.table.set({ id: row.id }, { ...runPatch, lastResult, updatedAt });
          }
          continue;
        }
        if (!overdue) {
          if (interrupted.length) await this.table.set({ id: row.id }, runPatch);
          continue;
        }
        if (replay) {
          repairs.push({ id: row.id, title: row.title, occurrenceAt: replay, status: "replay" });
          if (replay !== row.nextRunAt) {
            // Earlier occurrences of a cron schedule are skipped; the claim of `replay` records the run.
            repairs.push({ id: row.id, title: row.title, occurrenceAt: row.nextRunAt!, status: "missed" });
            const skipped = {
              ...newRun({ ...row, runs: recoveredRuns }, row.nextRunAt!, updatedAt, false),
              status: "missed" as const,
              finishedAt: updatedAt,
              error: runError("overdue"),
            };
            await this.table.set({ id: row.id }, { nextRunAt: replay, updatedAt, runs: retainRuns([...recoveredRuns, skipped]) });
          } else if (interrupted.length) {
            await this.table.set({ id: row.id }, runPatch);
          }
          continue;
        }
        const lastResult: ScheduleLastResult = { occurrenceAt: row.nextRunAt!, status: "missed", finishedAt: updatedAt };
        const skipped = {
          ...newRun({ ...row, runs: recoveredRuns }, row.nextRunAt!, updatedAt, false),
          status: "missed" as const,
          finishedAt: updatedAt,
          error: runError("overdue"),
        };
        const runs = retainRuns([...recoveredRuns, skipped]);
        repairs.push({ id: row.id, title: row.title, occurrenceAt: row.nextRunAt!, status: "missed" });
        if (row.kind === "once") {
          await this.table.set({ id: row.id }, { state: "completed", nextRunAt: null, lastResult, runs, updatedAt });
        } else {
          await this.table.set({ id: row.id }, { nextRunAt: nextRunAt(ruleOfRow(row), now), lastResult, runs, updatedAt });
        }
      }
      return repairs;
    });
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.tail.then(operation, operation);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Checking costs no model, so a watch comes due as often as a cron can say. */
  private minInterval(watch: ScheduleWatch | null): number {
    return watch ? 1 : this.limits.minCronIntervalMinutes;
  }

  private now(): Date {
    return new Date(this.clock.now());
  }

  private async assertEnabledCapacity(scope: ScheduleScope): Promise<void> {
    const enabled = await this.table.get({ ...scopeQuery(scope), state: "enabled" });
    if (enabled.length >= this.limits.maxEnabledSchedules) {
      throw reject("schedule_limit_reached", `channel already has ${this.limits.maxEnabledSchedules} enabled schedules`);
    }
  }

  private async fetchRow(scope: ScheduleScope, id: string): Promise<ScheduleRow> {
    const rows = await this.table.get({ ...scopeQuery(scope), id });
    if (!rows.length) throw reject("schedule_not_found", `schedule ${id} not found`);
    return rows[0];
  }
}

/**
 * The user of a direct schedule, i.e. the live private chat's conversation key. A platform with a direct-chat
 * prefix (OneBot's `private:<user>`) has rows written before the user was stored (and turns that already ran under
 * the channel id) mapped back to that user. Other platforms keep exactly what they stored.
 */
export function directUserId(platform: string, channelId: string, userId?: string | null): string | undefined {
  if (userId && userId !== channelId) return userId;
  const prefix = platformDefinition(platform)?.directChannelPrefix;
  if (prefix && channelId.startsWith(prefix) && channelId.length > prefix.length) return channelId.slice(prefix.length);
  return userId ?? undefined;
}

/** A group's schedules are found by the group alone: some were made in the private chat. */
function scopeQuery(scope: ScheduleScope): ScheduleQuery {
  if (scope.groupId) return { groupId: scope.groupId };
  return { type: scope.type, platform: scope.platform, selfId: scope.selfId, channelId: scope.channelId, groupId: scope.groupId ?? null };
}

/** The occurrence of an overdue row at most `REPLAY_GRACE_MS` before `nowMs`, if there is one. */
function graceOccurrence(row: ScheduleRow, nowMs: number): string | undefined {
  const earliest = nowMs - REPLAY_GRACE_MS;
  if (Date.parse(row.nextRunAt!) >= earliest) return row.nextRunAt!;
  if (row.kind === "once") return undefined;
  // Cron occurrences are at least 15 minutes apart, so the window holds one at most.
  const candidate = nextRunAt(ruleOfRow(row), new Date(earliest - 1));
  return Date.parse(candidate) <= nowMs ? candidate : undefined;
}

function ruleOfRow(row: ScheduleRow): ScheduleRule {
  return row.kind === "once" ? { kind: "once", at: row.at! } : { kind: "cron", cron: row.cron!, timeZone: row.timeZone };
}

/** The 子 bot a schedule is given to: `""` gives it back, `undefined` keeps `current`. */
function agentOf(input: string | undefined, current: string | null): string | null {
  if (input === undefined) return current;
  if (typeof input !== "string" || input.length > MAX_AGENT_LENGTH) throw reject("schedule_agent_invalid", "agent name too long");
  return input.trim() || null;
}

/** A 子 bot works in the background: its schedule is silent, and asking for the channel with one is refused. */
function deliveryOf(input: ScheduleDelivery | undefined, agent: string | null, current: ScheduleDelivery): ScheduleDelivery {
  if (!agent) return input ?? current;
  if (input === "channel") throw reject("schedule_agent_invalid", "agent requires silent delivery");
  return "silent";
}

function toSchedule(row: ScheduleRow): Schedule {
  const base = {
    id: row.id,
    type: row.type,
    platform: row.platform,
    selfId: row.selfId,
    channelId: row.channelId,
    ...(row.userId ? { userId: row.userId } : {}),
    title: row.title,
    prompt: row.prompt,
    ...(row.agent ? { agent: row.agent } : {}),
    ...(row.groupId ? { groupId: row.groupId } : {}),
    purpose: row.purpose ?? "task",
    delivery: row.delivery ?? "channel",
    timeZone: row.timeZone,
    state: row.state,
    nextRunAt: row.nextRunAt,
    lastResult: row.lastResult ?? undefined,
    ...(failuresInARow(row.runs ?? []) > 1 ? { failuresInARow: failuresInARow(row.runs ?? []) } : {}),
    ...(row.requesters?.length ? { requesters: row.requesters } : {}),
    ...(row.watch ? { watch: row.watch } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  return row.kind === "once" ? { ...base, kind: "once", at: row.at! } : { ...base, kind: "cron", cron: row.cron! };
}

function compareByNextRun(a: Schedule, b: Schedule): number {
  if (a.nextRunAt === null && b.nextRunAt === null) return a.id.localeCompare(b.id);
  if (a.nextRunAt === null) return 1;
  if (b.nextRunAt === null) return -1;
  return a.nextRunAt.localeCompare(b.nextRunAt) || a.id.localeCompare(b.id);
}

/** A watch's checks change nothing its owner set, so they never make an open edit stale. */
function scheduleRevision(task: Schedule): string {
  return contentHash(JSON.stringify(task.watch ? { ...task, nextRunAt: null, watch: task.watch.command } : task));
}

/** Only a recurring task watches: a heartbeat looks for itself, and a one-time task has nothing to compare with. */
function validateWatch(watch: ScheduleWatch | null, purpose: unknown, kind: string): void {
  if (!watch) return;
  if (!watch.command.trim() || watch.command.length > MAX_WATCH_LENGTH) throw reject("schedule_watch_invalid", "empty or overlong command");
  if (purpose === "heartbeat" || kind !== "cron") throw reject("schedule_watch_invalid", "a watch needs a recurring task");
}

/** A group's schedule is one of its bots' work: it names the bot, and the group has no heartbeat. */
function validateGroup(groupId: string | null | undefined, agent: string | null, purpose: unknown): void {
  if (!groupId) return;
  if (!agent) throw reject("schedule_agent_invalid", "a group's schedule needs a bot");
  if (purpose === "heartbeat") throw reject("invalid_purpose", "a group has no heartbeat");
}

function validatePurpose(purpose: unknown, platform: string, type: string, kind: string): void {
  if (purpose !== undefined && purpose !== "task" && purpose !== "heartbeat") throw reject("invalid_purpose", "invalid purpose");
  if (purpose !== "heartbeat") return;
  if (!supportsHeartbeat(platform, type)) {
    throw reject("heartbeat_unsupported", `${platform}/${type} does not support heartbeats`);
  }
  if (kind !== "cron") throw reject("heartbeat_requires_recurring", "heartbeat needs a cron rule");
}
