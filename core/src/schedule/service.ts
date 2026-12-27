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

/** Changing a plan is rarer than making one: schedule_update comes with this skill. */
const SCHEDULE_EDIT_SKILL = {
  name: "schedule-edit",
  description: "修改、暂停、恢复或取消已有的定时任务和心跳（本会话或其他会话的）。",
  instructions: `# 修改定时任务

- 先用 schedule_list 找到计划的 id（别的会话的用 all=true），再用 schedule_update 改。
- 标题和提示词是用户定的，用户要求时才改。
- watch 换成新命令会先试运行一次，以那次的输出为起点；空字符串去掉它，以后每次到期都执行。
- 暂停用 state=paused，恢复用 state=enabled；cancelled 不可恢复，确定不要了才用。`,
  tools: ["schedule_update"],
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
}

/** The part of Core's `ctx.yesimbot` the schedule needs. */
export interface ScheduleHostApi {
  readonly agent: { use(plugin: ChannelPlugin): () => void };
  readonly identity: { conversation(scope: ChannelContext): Promise<Parameters<typeof protectPluginTools>[1]> };
  readonly messenger: DuePoster;
  readonly tasks: BackgroundRunner;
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
 * The Schedule capability. It recovers and arms the earliest-due timer on `start`, registers one
 * current-channel AgentPlugin factory and publishes the console's manager. `stop` closes scheduler admission and clears
 * the timer while leaving persisted rows intact.
 */
export class ScheduleService implements ChannelPlugin {
  public readonly id = "core";
  public readonly store: ScheduleStore;

  private readonly log: Logger;
  private scheduler?: ScheduleScheduler;
  private disposeAgentPlugin?: () => void;
  private started = false;
  private generation = 0;

  public constructor(
    private readonly deps: ScheduleServiceDeps,
    limits: ScheduleLimits,
  ) {
    this.log = deps.logger ?? logger("yesimbot.schedule");
    this.store = new ScheduleStore(deps.table, deps.clock, limits);
  }

  public async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const generation = ++this.generation;
    let scheduler: ScheduleScheduler | undefined;
    try {
      scheduler = new ScheduleScheduler(this.store, {
        messenger: this.deps.host.messenger,
        tasks: this.deps.host.tasks,
        shell: this.deps.shell,
        timer: this.deps.timer,
        clock: this.deps.clock,
        heartbeats: this.deps.heartbeats,
        logger: this.log,
      });
      this.scheduler = scheduler;
      await scheduler.start();
      if (!this.started || generation !== this.generation) {
        scheduler.stop();
        return;
      }
      this.disposeAgentPlugin = this.deps.host.agent.use(this);
      this.log.info("service.started");
    } catch (cause) {
      scheduler?.stop();
      if (generation === this.generation) {
        this.started = false;
        this.scheduler = undefined;
      }
      throw cause;
    }
  }

  public async setup(scope: ChannelContext, bot: ChatAccount, runtime?: ChannelPluginSetupContext): Promise<SkillfulPlugin | null> {
    if (!this.scheduler) return null;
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
    this.generation++;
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
