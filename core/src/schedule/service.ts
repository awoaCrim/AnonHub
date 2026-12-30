import type { AgentTool } from "@yesimbot/agent-runtime";
import { channelStorageDirectory } from "@yesimbot/contracts";
import { supportsHeartbeat } from "@yesimbot/contracts/platforms";
import { AppError, logger, type Clock, type Logger } from "@yesimbot/foundation";

import type { ChatAccount } from "../accounts.js";
import type { ChannelPlugin, ChannelPluginSetupContext } from "../agents/index.js";
import { CONVERSATION_PROFILE } from "../agents/profile.js";
import type { ChannelContext } from "../channels/index.js";
import type { Heartbeats } from "../heartbeat/index.js";
import { createPreferenceTool } from "../heartbeat/tools.js";
import type { SkillfulPlugin } from "../skills/index.js";
import { toolSelected } from "../tasks/agents.js";
import { protectPluginTools, toolAllowed } from "../tool-policy.js";
import { reject } from "./errors.js";
import { conversationOf, ScheduleScheduler, type BackgroundRunner, type DuePoster, type ScheduleTimer, type WatchShell } from "./scheduler.js";
import { ScheduleStore, type ScheduleScope, type ScheduleTable } from "./store.js";
import type { ScheduleLimits } from "./time.js";
import { createScheduleTools } from "./tools.js";
import type { ManagedScheduleUpdate, Schedule, ScheduleCreateInput, ScheduleRunsSnapshot } from "./types.js";

/** Changing a plan is rarer than making one: schedule_update and schedule_delete come with this skill. */
const SCHEDULE_EDIT_SKILL = {
  name: "schedule-edit",
  description: "修改、暂停、恢复、取消或删除已有的定时任务和心跳。",
  instructions: `# 修改定时任务

- 先用 schedule_list 找到计划的 id，再用 schedule_update 改。
- 标题和提示词是用户定的，用户要求时才改。
- watch 换成新命令会先试运行一次，以那次的输出为起点；空字符串去掉它，以后每次到期都执行。
- 暂停用 state=paused，恢复用 state=enabled；cancelled 不可恢复，确定不要了才用。
- 已完成或已取消的，用户要求删除或清理时用 schedule_delete 删掉，可以一次给多个 id；执行记录一起删，不可恢复。`,
  tools: ["schedule_update", "schedule_delete"],
};

/** What the console's schedule pages call, as Core's `schedules`. */
export interface ScheduleManager {
  /** `watching`: what the heartbeats of its conversation look after. */
  list(): Promise<Array<Schedule & { revision: string; watching?: { what: string; state: string }[] }>>;
  /** Trusted hosts only: a schedule of the conversation `scope` names. */
  create(scope: ScheduleScope, input: ScheduleCreateInput): Promise<void>;
  runs(id: string, before?: string): Promise<ScheduleRunsSnapshot>;
  update(id: string, revision: string, input: ManagedScheduleUpdate): Promise<void>;
  delete(id: string, revision: string): Promise<void>;
  /** Has a plan done now, whatever its times; false when the check of its watch, unless skipped, found nothing new. */
  run(id: string, options?: { skipCheck?: boolean }): Promise<boolean>;
}

/** The part of Core's `ctx.yesimbot` the schedule needs. */
export interface ScheduleHostApi {
  readonly agent: { use(plugin: ChannelPlugin): () => void };
  readonly identity: { conversation(scope: ChannelContext): Promise<Parameters<typeof protectPluginTools>[1]> };
  readonly messenger: DuePoster;
  readonly tasks: BackgroundRunner;
  isOwnerContext(context: ChannelContext): boolean;
}

export interface ScheduleServiceDeps {
  readonly table: ScheduleTable;
  readonly host: ScheduleHostApi;
  readonly shell: WatchShell;
  readonly timer: ScheduleTimer;
  readonly clock: Clock;
  /** When heartbeats run and speak, and what they look after. */
  readonly heartbeats: Heartbeats;
  readonly logger?: Logger;
}

/**
 * The Schedule capability. `start` registers one current-channel AgentPlugin factory and publishes the console's
 * manager, `run` recovers and arms the earliest-due timer. `stop` closes scheduler admission and clears
 * the timer while leaving persisted rows intact.
 */
export class ScheduleService implements ChannelPlugin {
  public readonly id = "core";
  public readonly store: ScheduleStore;

  private readonly log: Logger;
  private scheduler?: ScheduleScheduler;
  private disposeAgentPlugin?: () => void;
  private started = false;

  public constructor(
    private readonly deps: ScheduleServiceDeps,
    limits: ScheduleLimits,
  ) {
    this.log = deps.logger ?? logger("yesimbot.schedule");
    this.store = new ScheduleStore(deps.table, deps.clock, limits);
  }

  /** Conversations get the tools and the console its manager; nothing comes due before `run`. */
  public start(): void {
    if (this.started) return;
    this.started = true;
    this.disposeAgentPlugin = this.deps.host.agent.use(this);
    this.log.info("service.started");
  }

  /**
   * Schedules come due from now on, those missed while the process was down first. Called once the accounts, models and
   * extensions they need are there (production, 2026-12-25: one due while the host was starting failed for want of its
   * account).
   */
  public async run(): Promise<void> {
    if (!this.started || this.scheduler) return;
    this.scheduler = new ScheduleScheduler(this.store, {
      messenger: this.deps.host.messenger,
      tasks: this.deps.host.tasks,
      shell: this.deps.shell,
      timer: this.deps.timer,
      clock: this.deps.clock,
      heartbeats: this.deps.heartbeats,
      isOwner: (context) => this.deps.host.isOwnerContext(context),
      logger: this.log,
    });
    await this.scheduler.start();
  }

  public async setup(scope: ChannelContext, bot: ChatAccount, runtime?: ChannelPluginSetupContext): Promise<SkillfulPlugin | null> {
    if (!this.started) return null;
    const group = runtime?.group;
    const profile = runtime?.profile ?? CONVERSATION_PROFILE;
    const scheduleScope = { ...scope, selfId: bot.selfId, ...(group ? { groupId: group.id } : {}) } as ScheduleScope;
    // Heartbeats are the conversation's: a console group has none.
    const channel = !group && supportsHeartbeat(scope.platform, scope.type) ? channelStorageDirectory({ ...scope, selfId: bot.selfId }) : undefined;
    const heartbeatTools: AgentTool[] =
      channel === undefined || profile.preferences !== "write" ? [] : [createPreferenceTool(this.deps.heartbeats, channel, () => this.heartbeatsChanged())];
    const conversation = await this.deps.host.identity.conversation(scheduleScope);
    // A watch is a command: only whoever may run commands here sets one.
    const watches =
      toolAllowed(conversation, { name: "computer_exec", pluginId: this.id, contexts: ["direct", "group"] }) &&
      toolSelected(runtime?.agent?.tools ?? [], "computer_exec");
    return protectPluginTools(
      {
        name: "schedule",
        tools: () => [
          ...createScheduleTools(scheduleScope, this.store, {
            rearm: () => this.scheduler?.rearm() ?? Promise.resolve(),
            agents: async (name) => this.deps.host.tasks.bot?.(name),
            member: group?.agent,
            everywhere: this.deps.host.isOwnerContext(scope),
            ...(watches ? { shell: this.deps.shell } : {}),
          }),
          ...heartbeatTools,
        ],
        skills: [SCHEDULE_EDIT_SKILL],
      } satisfies SkillfulPlugin,
      conversation,
      this.id,
      undefined,
      profile.role,
    );
  }

  /** Takes changed limits; the heartbeats' next times are worked out again, for changed quiet hours or time zone. */
  public async reconfigure(limits: ScheduleLimits): Promise<void> {
    this.store.limits = limits;
    if (this.started) await this.heartbeatsChanged();
  }

  public stop(): void {
    this.started = false;
    this.disposeAgentPlugin?.();
    this.disposeAgentPlugin = undefined;
    this.scheduler?.stop();
    this.scheduler = undefined;
    this.log.info("service.stopped");
  }

  /** The console's view; every call but `list` is refused while the service is stopped. */
  public manager(): ScheduleManager {
    const available = () => {
      if (!this.started) throw new AppError("schedules_unavailable", { effect: "none" });
    };
    return {
      list: async () =>
        (await this.store.listAll()).map((row) =>
          row.purpose === "heartbeat"
            ? { ...row, watching: this.deps.heartbeats.watched(conversationOf(row)).map(({ what, state }) => ({ what, state })) }
            : row,
        ),
      create: async (scope, input) => {
        available();
        await this.store.create(scope, input);
        await this.rearm();
      },
      runs: (id, before) => {
        available();
        return this.store.listRunsManaged(id, before);
      },
      update: async (id, revision, input) => {
        available();
        const agent = input.agent?.trim();
        if (agent && !(await this.deps.host.tasks.bot?.(agent))) throw reject("schedule_agent_invalid", "unknown agent");
        await this.store.updateManaged(id, revision, input);
        await this.rearm();
      },
      delete: async (id, revision) => {
        available();
        await this.store.deleteManaged(id, revision);
        await this.rearm();
      },
      run: async (id, options) => {
        // Nothing runs before the accounts and models are there.
        if (!this.scheduler) throw new AppError("schedules_unavailable", { effect: "none" });
        return this.scheduler.runNow(id, options);
      },
    };
  }

  private async heartbeatsChanged(): Promise<void> {
    await this.store.reviseHeartbeats();
    await this.rearm();
  }

  private async rearm(): Promise<void> {
    await this.scheduler?.rearm();
  }
}
