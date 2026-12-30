import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

import { createEntry, EphemeralImageProjectionStore } from "@yesimbot/agent-runtime";
import { builtinToolDeclarations, channelStorageDirectory, SANDBOX_DEVICE_ID } from "@yesimbot/contracts";
import { isRetiredPlatform } from "@yesimbot/contracts/platforms";
import { ROLE_CARD_PICTURE_MAX_BYTES } from "@yesimbot/contracts/role-cards";
import { closeStateDb, configureStorage, errorFields, formatForModel, logger, parseConfig, setTimeZone, systemClock } from "@yesimbot/foundation";

import type { ChatAccount, SameAccount } from "./accounts.js";
import { Agents } from "./agents/index.js";
import { Instructions } from "./agents/instructions.js";
import { backgroundProfile } from "./agents/profile.js";
import { createReadTool, sleep } from "./agents/tools.js";
import { Approvals, type ApprovalRecord } from "./approvals/index.js";
import { Channels, contextFromRecord, type ChannelContext } from "./channels/index.js";
import { isOwnerConversation } from "./channels/owner.js";
import { moduleConfig, type Config } from "./config.js";
import { CONVERSATION_ERRORS, conversationError } from "./conversations/errors.js";
import type { ConversationReadOptions } from "./conversations/index.js";
import { Devices, RuntimeIdentity, type OperationResult } from "./devices.js";
import type { CoreEventBus } from "./events.js";
import { Heartbeats, type HeartbeatNotice } from "./heartbeat/index.js";
import { WORTH_TELLING } from "./heartbeat/prompt.js";
import type { MemoryLibrary } from "./memory/library.js";
import { MemoryService } from "./memory/service.js";
import { MessageBatchRegistry } from "./message-batches/index.js";
import { CHANNEL_TYPE, type MessageRecord } from "./messages/index.js";
import { formatParts } from "./messages/parts.js";
import { Messenger } from "./messengers/index.js";
import { ModelService, type ModelServiceHost } from "./models/index.js";
import { defaultNetworkPolicyFile, startNetworkPolicy } from "./network.js";
import { ChannelOverrides } from "./overrides.js";
import { PinService } from "./pins/service.js";
import type { Resources, ResourceSettings } from "./resources/index.js";
import { Roleplay } from "./roleplay/roleplay-service.js";
import type { PromptPreview } from "./runtimes/context-assembler.js";
import { resolveReadImagePolicy, Runtimes } from "./runtimes/index.js";
import { createModelInputPlugin } from "./runtimes/model-input.js";
import type { WatchShell } from "./schedule/scheduler.js";
import { ScheduleService, type ScheduleManager } from "./schedule/service.js";
import { sqliteScheduleTable } from "./schedule/table.js";
import { WATCH_TIMEOUT_MS } from "./schedule/watch.js";
import { conceal, createSecretsPlugin, reveal } from "./secrets/index.js";
import { createSkillsPlugin, Skills } from "./skills/index.js";
import type { TaskAgent } from "./tasks/agents.js";
import { compactionSettings } from "./tasks/compaction.js";
import { conversationTaskContext } from "./tasks/context.js";
import { TASK_ERRORS, taskError } from "./tasks/errors.js";
import { EXECUTOR_POLL_MS } from "./tasks/executor.js";
import { agentHasTool, Tasks, WORKER_TOOLS, type TaskOrigin } from "./tasks/manager.js";
import { selectTaskModel, taskModelChoices } from "./tasks/models.js";
import { taskSourceMatchesScope } from "./tasks/source.js";
import type { TaskRecord } from "./tasks/store.js";
import { runtimeToolBoundary } from "./tasks/tool-execution.js";
import { declareBuiltinTools } from "./tool-policy.js";
import { writeToolsOffered } from "./tools/writes.js";
import { WorkspaceService } from "./workspace/service.js";

const SYSTEM_CLOCK = systemClock();

/** The latest messages of its conversation a heartbeat's background run reads first. */
const SCHEDULE_HISTORY_MESSAGES = 60;

const log = logger("yesimbot.core");

/**
 * No task waits for the user (user, 2026-12-25): one that cannot go on ends and says what it lacks, and the main bot
 * deals with it. Most of what such a report asks of the user the bot can do itself.
 */
const BLOCKED_WORK =
  "报告说缺登录、验证码、扫码、授权或信息才没做完的，由你接手：先核对它是不是委派的那件事、是不是真的只有对方能做；做事约定和授权允许、你或新的后台任务能做的（打开开关或面板选项、查日志、装软件、改配置、换下载源）就自己接着做或委派，不转给对方。真的只有对方能做的，在对话里说清具体要什么，";
/** A schedule's run is not carried on: the next one starts anew. */
const NEXT_RUN = "条件齐了等下次执行，等不及的就另外委派。";
// Preview, 2026-12-20: background work failed for a day on a used-up model while the main bot let it be; a model picked
// for one run alone fails again on the next.
const MODEL_SWITCH =
  "失败出在模型本身（额度用完、不支持某类输入、服务一直不可用、已不在可选模型里）时换模型：先看 task_status 里各模型最近的状态，换到最近成功过、之后没再出错的，最近出错的不换回。" +
  "模型自己出了问题，用 instance_model_switch 一次换掉：用它的 bot、后台模型列表的先后和没做完的任务都换过去；模型没坏、只是不适合某个 bot 的工作（比如不能看图），用 task_agent 只改那个 bot 的。" +
  "没做完的任务会自己用新模型接着做，不要取消重建；已经失败的，换好后用 task_control 的 update 让它接着做，定时任务等下次执行就行。";

export interface ConversationArchiveRequest {
  readonly channel: string;
  readonly session: string;
}

/**
 * What a host gives Core (leave-koishi 6.1): Koishi's service adapts its Context to it today, `apps/server` after Koishi.
 * Everything platform- or host-specific (Sessions, chat commands, log sinks, form pickers) stays with the host.
 */
export interface CoreHost {
  /** The instance directory that relative paths resolve against. */
  readonly baseDir: string;
  /** The `yesimbot` module's config as stored; Core parses it. */
  readonly config: unknown;
  /** What runtimes and the model registry announce, and the registry revision they follow. */
  readonly events: CoreEventBus & Pick<ModelServiceHost, "emit">;
  /** The live account for a platform and account ID, from the host's adapters or connectors. */
  account(platform: string, selfId: string): ChatAccount | undefined;
  /** Every account online now; one that comes online later is told to Core through `accountOnline`. */
  accounts(): readonly ChatAccount[];
  /** Whether two handles are one account; identity when absent. */
  readonly sameAccount?: SameAccount;
  /** The account a shared conversation is assigned to; none when absent. */
  assignee?(context: ChannelContext): Promise<string | undefined>;
  /** The member runtime this instance serves (`YESIMBOT_TENANT_ID`), if any. */
  readonly tenantId?: string;
}

export interface ConversationAccess {
  read(context: ChannelContext, options: ConversationReadOptions): Promise<MessageRecord[]>;
  locate(context: ChannelContext): Promise<{ channel: string; session: string }>;
  /** Trusted transports only. Records actual output without adding a second model message. */
  recordSent(context: ChannelContext, message: Pick<MessageRecord, "messageId" | "timestamp" | "parts">): Promise<void>;
  /** Trusted instance administration only; callers must authenticate before invoking. */
  archive(request: ConversationArchiveRequest): Promise<void>;
  /** Read-only: the prompt this conversation's model receives, section by section. Starts its runtime if needed. */
  prompt(context: ChannelContext): Promise<PromptPreview>;
  /** Trusted transports only: stop the conversation's running turn. False when nothing was running. */
  interrupt(context: ChannelContext): Promise<boolean>;
}

/**
 * What modules use of Core, under any host: `ctx.yesimbot` under Koishi, `ctx.core` of an extension. Trusted members are
 * marked on {@link ConversationAccess}.
 */
export interface CoreService {
  readonly config: Config;
  readonly model: ModelService;
  /** `accept` takes a connector's input (convention 09): the record is made only once its conversation is admitted. */
  readonly messenger: Pick<Messenger, "accept" | "post" | "postAndReport" | "deliver" | "whisper" | "hear">;
  readonly message: Pick<MessageBatchRegistry, "use">;
  readonly agent: Pick<Agents, "use" | "will" | "toolGroups">;
  readonly resource: Resources;
  readonly identity: RuntimeIdentity;
  readonly devices: Devices;
  readonly tasks: Tasks;
  /** Every conversation's schedules and heartbeats, for the console. */
  readonly schedules: ScheduleManager;
  /** The long-term memory library, for the console. */
  readonly memory: MemoryLibrary;
  /** Whether this is one of the owner's own conversations: their web chat, or a private chat of an account in `ownerAccounts`. */
  isOwnerContext(context: ChannelContext): boolean;
  /** A conversation as the origin of a task made for it outside a turn of its own. */
  taskOrigin(scope: ChannelContext): Promise<TaskOrigin>;
  /** The bots' AGENTS.md; without a character, the main bot's. */
  readonly instructions: Pick<Instructions, "read" | "write" | "subscribe" | "lessons">;
  /** One conversation's own reply model (the web chat's choice). */
  readonly overrides: Pick<ChannelOverrides, "get" | "set">;
  readonly conversation: ConversationAccess;
  /** The operator's skills on disk (`skillPaths`); a module's own skills come with its channel plugin. */
  readonly skills: Pick<Skills, "list" | "write" | "remove">;
  /** What the bot may do only once someone approves it, in the chat or on the console's card. */
  readonly approvals: Approvals;
}

/**
 * Core, composed from host-neutral parts: the model registry, channels, runtimes, background tasks and the kernel
 * messenger. Construct it once per instance, call `start()`, then `ready()` once every module has registered (model
 * providers among them), and `stop()` on shutdown.
 */
export class YesImBotCore implements CoreService {
  /** Replaced by `reconfigure`: read it where it is used, never keep a copy. */
  public config: Config;
  public readonly model: ModelService;
  public readonly messenger: Messenger;
  public readonly message: MessageBatchRegistry;
  public readonly agent: Agents;
  public readonly channels: Channels;
  /** The channels as modules read them: resources by conversation. */
  public readonly resource: Resources;
  public readonly runtimes: Runtimes;
  public readonly identity: RuntimeIdentity;
  public readonly devices: Devices;
  public readonly tasks: Tasks;
  public readonly instructions: Instructions;
  /** One conversation's own reply model (the web chat's choice). */
  public readonly overrides: ChannelOverrides;
  public readonly conversation: ConversationAccess;
  public readonly skills: Skills;
  public readonly approvals: Approvals;
  /** Role cards: the main bot's character (`characterCard`) and every card as a 普通 bot. */
  public readonly roleplay: Roleplay;
  /** Schedules and heartbeats: the table, the timer and the schedule tools. */
  private readonly schedule: ScheduleService;
  /** When heartbeats run and speak, what they may say and what they told. */
  private readonly heartbeats: Heartbeats;
  /** Long-term memory: each conversation's notes, the recall and remember tools and the daily tidying. */
  private readonly memories: MemoryService;
  /** Each conversation's pinned list: the `pin` tool and the list in every request. */
  private readonly dataRoot: string;
  private readonly pins: PinService;
  private disposeModelWatch?: () => void;
  /** The sandboxed bash and files, the bound computer's tools, rendering and the `workspace://` reader. */
  private readonly workspace: WorkspaceService;
  /** The model registry loading, once Core is ready; interrupted tasks resume only after it. */
  private modelStart?: Promise<void>;

  private readonly network: Promise<() => void>;
  private stopped = false;
  /** Every extension has started: an account coming online takes up its conversations' unfinished inputs. */
  private resuming = false;

  public constructor(private readonly host: CoreHost) {
    const config = parseConfig(moduleConfig, host.config ?? {});
    this.config = config;
    setTimeZone(config.timeZone);
    const core = this;
    const dataRoot = resolve(host.baseDir, config.basePath || "data/yesimbot");
    this.dataRoot = dataRoot;
    // Shared module data (`.trellis/spec/conventions/08-storage.md`): `<data root>/state.sqlite` and `<data root>/<module>/`.
    configureStorage({ dataRoot });
    // The egress policy of every outbound request (`.trellis/spec/conventions/05-network.md`).
    this.network = startNetworkPolicy({ file: resolve(host.baseDir, defaultNetworkPolicyFile()) });
    this.identity = new RuntimeIdentity(dataRoot, host.tenantId);
    this.devices = new Devices(this.identity, systemClock());
    this.model = new ModelService({ baseDir: host.baseDir, emit: host.events.emit.bind(host.events), streamRequests: () => core.config.modelStream }, config);
    this.channels = new Channels({
      // Against the instance directory, not the working directory: only Koishi always started inside the former.
      basePath: config.basePath ? resolve(host.baseDir, config.basePath) : host.baseDir,
      ...resourceSettings(config),
    });
    this.resource = this.channels;
    this.skills = new Skills(config.skillPaths, host.baseDir, () => this.agent.skillsChanged());
    this.agent = new Agents(
      {
        get replyTriggers() {
          return core.config.replyTriggers;
        },
      },
      () => this.skills.list(),
    );
    this.message = new MessageBatchRegistry();
    this.overrides = new ChannelOverrides((context) => this.runtimes.release(context));
    this.approvals = new Approvals(systemClock(), (record) => this.approvalDecided(record));
    this.tasks = new Tasks(resolve(dataRoot, "tasks"), this.taskHost());
    this.roleplay = new Roleplay(this, () => this.config.characterCard, host.baseDir);
    this.heartbeats = new Heartbeats(this.config.heartbeat, SYSTEM_CLOCK);
    this.schedule = new ScheduleService(
      {
        table: sqliteScheduleTable(),
        host: this,
        shell: (schedule, command) => this.watchShell(schedule, command),
        timer: (callback, milliseconds) => {
          const timer = setTimeout(callback, milliseconds);
          return () => clearTimeout(timer);
        },
        clock: SYSTEM_CLOCK,
        heartbeats: this.heartbeats,
      },
      this.config.schedules,
    );
    this.pins = new PinService({ host: this, clock: SYSTEM_CLOCK }, this.config.pins);
    this.memories = new MemoryService(
      {
        host: this,
        conversations: () => this.channels.contexts(),
        clock: SYSTEM_CLOCK,
        interval: (callback, milliseconds) => {
          const timer = setInterval(callback, milliseconds);
          return () => clearInterval(timer);
        },
      },
      this.config.memory,
    );
    this.workspace = new WorkspaceService({ host: this, baseDir: host.baseDir, clock: SYSTEM_CLOCK }, this.config.workspace);
    const folder = (character = this.tasks.characters?.main) => (character && this.tasks.characters?.folder(character)) || dataRoot;
    this.instructions = new Instructions({ path: (character) => join(folder(character), "AGENTS.md") }, (plugin) => this.agent.use(plugin));
    this.runtimes = new Runtimes(host.events, this.channels, this.model, config, this.agent, this.message, this.overrides, this.tasks, host.sameAccount);
    this.messenger = new Messenger({
      allowedChannels: () => this.config.allowedChannels,
      channels: this.channels,
      runtimes: this.runtimes,
      account: (platform, selfId) => host.account(platform, selfId),
      assignee: async (context) => (await host.assignee?.(context)) || undefined,
    });
    this.conversation = this.conversationAccess();
  }

  public async start(): Promise<void> {
    await this.identity.tenantId();
    await this.channels.start();
    await this.skills.start();
    await this.tasks.start();
    await this.roleplay.start();
    await this.memories.carryOver({
      dataRoot: this.dataRoot,
      keep: async (context, bytes) => (await this.channels.resolve(context)).resources.assets.put(bytes),
    });
    this.schedule.start();
    this.memories.start();
    this.pins.start();
    await this.workspace.start();
    this.disposeModelWatch = this.host.events.on("yesimbot/model-registry-changed", () => this.memories.modelsChanged());
  }

  public get schedules(): ScheduleManager {
    return this.schedule.manager();
  }

  public get memory(): MemoryLibrary {
    return this.memories.library;
  }

  public isOwnerContext(context: ChannelContext): boolean {
    return isOwnerConversation(context, this.config.ownerAccounts);
  }

  /** Core has started: the model registry loads its providers. */
  public ready(): void {
    this.modelStart = this.model.start();
    this.modelStart.catch((error: unknown) => log.warn("core.ready_failed", { ...errorFields(error) }));
  }

  /**
   * Every extension has started: schedules come due from now on and the tasks a restart cut off carry on, each run set up with every module's tools and
   * skills (production 2026-12-21: a task resumed before the MCP servers connected ran without their tools).
   */
  public extensionsStarted(): void {
    void (this.modelStart ?? Promise.resolve())
      .then(() => {
        if (this.stopped) return;
        this.tasks.resumeInterrupted();
        this.resuming = true;
        for (const account of this.host.accounts()) this.accountOnline(account);
        return this.schedule.run();
      })
      .catch((error: unknown) => log.warn("core.resume_failed", { ...errorFields(error) }));
  }

  /**
   * An account came online: its conversations take up the inputs the last process left without their turn. Before every
   * extension has started this waits for `extensionsStarted`, which takes up every account online by then.
   */
  public accountOnline(account: ChatAccount): void {
    if (!this.resuming || this.stopped) return;
    this.messenger.resume(account).catch((error: unknown) => log.warn("core.resume_failed", { platform: account.platform, ...errorFields(error) }));
  }

  public async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.workspace.stop();
    this.disposeModelWatch?.();
    this.pins.stop();
    this.memories.stop();
    this.schedule.stop();
    await this.roleplay.stop();
    await this.tasks.stop();
    await this.messenger.stop();
    this.model.stop();
    (await this.network)();
    closeStateDb();
  }

  /**
   * Takes a changed config in place, whatever changed (user, 2026-12-22: no settings change restarts Core): each part
   * takes its own settings, running turns and tasks go on, conversations rebuild once idle. Only the data directory
   * stays as it is until the next start. Rejects when the new skills or workspace cannot be used; the caller then puts
   * the previous config back the same way.
   */
  public async reconfigure(raw: unknown): Promise<void> {
    const previous = this.config;
    const next: Config = { ...parseConfig(moduleConfig, raw ?? {}), basePath: previous.basePath };
    const changed = (...fields: (keyof Config)[]) => fields.some((field) => JSON.stringify(next[field]) !== JSON.stringify(previous[field]));
    this.config = next;
    setTimeZone(next.timeZone);
    this.channels.reconfigure(resourceSettings(next));
    this.pins.reconfigure(next.pins);
    this.memories.reconfigure(next.memory);
    this.heartbeats.reconfigure(next.heartbeat);
    this.tasks.limitsChanged();
    if (changed("chatModel", "auxiliaryModel", "visionModel", "videoInput")) this.model.reconfigure(next);
    if (changed("characterCard")) void this.roleplay.start().catch((error: unknown) => log.warn("core.roleplay_failed", { ...errorFields(error) }));
    void this.runtimes.reconfigure(next).catch((error: unknown) => log.warn("core.reconfigure_failed", { ...errorFields(error) }));
    if (changed("schedules", "heartbeat", "timeZone")) await this.schedule.reconfigure(next.schedules);
    if (changed("skillPaths")) await this.skills.reconfigure(next.skillPaths);
    // The skills are mounted in the sandbox.
    if (changed("skillPaths", "workspace")) await this.workspace.reconfigure(next.workspace);
  }

  /** The models a bot's work may run on, the default first. */
  private modelChoices(scope?: ChannelContext) {
    const config = this.config;
    if (config.taskModels?.length) return taskModelChoices(config.taskModels, undefined);
    try {
      const current = this.model.resolveChatModel(scope ? this.runtimes.chatModelFor(scope) : (config.chatModel ?? ""), scope).fullId;
      return taskModelChoices(undefined, current);
    } catch {
      return [];
    }
  }

  /** Each model the work may use, in a line: whether it reads images, its window, and what the owner wrote of it. */
  private modelProfiles(scope?: ChannelContext): Record<string, string> {
    const notes = this.config.taskModelNotes ?? {};
    return Object.fromEntries(
      this.modelChoices(scope).map((ref) => {
        let traits: string;
        try {
          const chat = this.model.resolveChatModel(ref, scope);
          const window = chat.entry.limit?.context;
          traits = [
            resolveReadImagePolicy(chat, undefined, this.config.imageInput).mode === "native" ? "能看图" : "不能看图",
            ...(window ? [`上下文 ${Math.round(window / 1000)}K`] : []),
          ].join("，");
        } catch {
          traits = "当前不可用";
        }
        const note = notes[ref]?.trim();
        return [ref, note ? `${traits}；${note}` : traits];
      }),
    );
  }

  /** A background heartbeat runs on the auxiliary model; without a usable one, on the bots' default like other schedules. */
  private heartbeatModel(scope?: ChannelContext): string | undefined {
    if (!this.config.auxiliaryModel?.trim()) return undefined;
    try {
      const model = this.model.resolveAuxiliaryModel("heartbeat", scope);
      // It reports through a tool.
      return model.entry.toolCall === false ? undefined : model.fullId;
    } catch {
      return undefined;
    }
  }

  /**
   * Heartbeats and schedules in the background think as much as their own setting says; other work as its model is set.
   * The temperature is the 子 bot's own, else the heartbeat's, else the model's.
   */
  private workerModel(record: Pick<TaskRecord, "heartbeat" | "kind" | "modelRef">, scope: ChannelContext, agent?: Pick<TaskAgent, "temperature">) {
    const heartbeat = record.heartbeat && record.modelRef ? this.heartbeatModel(scope) : undefined;
    const ref = selectTaskModel(
      [...this.modelChoices(scope), ...(heartbeat ? [heartbeat] : [])],
      record.modelRef,
      this.model.listChatModels().map((model) => model.fullId),
    );
    const thinkingLevel = record.kind === "schedule" && (record.heartbeat ? this.config.heartbeat : this.config.schedules).thinkingLevel;
    const temperature = agent?.temperature ?? (record.heartbeat ? this.config.heartbeat.temperature : undefined);
    try {
      const chat = this.model.resolveChatModel(ref, scope);
      // A model without reasoning is asked for none: some services refuse the parameter.
      const thinks = thinkingLevel && chat.entry.reasoning !== false;
      if (!thinks && temperature === undefined) return chat;
      return this.model.resolveChatModel(ref, scope, { ...(thinks ? { thinkingLevel } : {}), temperature });
    } catch {
      throw taskError(TASK_ERRORS.task_model_unavailable);
    }
  }

  public async taskOrigin(scope: ChannelContext): Promise<TaskOrigin> {
    const channel = await this.channels.resolve(scope);
    return { scope, channel: channelStorageDirectory(scope), session: `${channel.conversation.currentSessionId()}.jsonl` };
  }

  /** Runs a schedule's watch where the bot doing the schedule would run it; secrets are filled in only for the command. */
  private async watchShell(...[schedule, command]: Parameters<WatchShell>): ReturnType<WatchShell> {
    const { platform, type, channelId, selfId, userId, agent: name } = schedule;
    const scope = { platform, type, channelId, selfId, ...(userId ? { userId } : {}) } as ChannelContext;
    const agent = name ? await this.tasks.bot(name) : undefined;
    // A 子 bot has the computer it was given or none; a 普通 bot and the main bot use the one they work on now.
    if (agent && !agent.character && !agent.computer) return { unavailable: "这个 bot 没有电脑" };
    const device =
      agent && !agent.character ? agent.computer! : (this.devices.workspaceDevice(scope, agent?.character ? name : undefined) ?? SANDBOX_DEVICE_ID);
    const { secrets } = this.config;
    try {
      const result = await this.devices.invoke(device, {
        scope,
        operationId: randomUUID(),
        capability: "computer.shell",
        method: "exec",
        input: { command: reveal(command, secrets), timeoutMs: WATCH_TIMEOUT_MS },
        expiresAt: SYSTEM_CLOCK.now() + WATCH_TIMEOUT_MS + 15_000,
      });
      if (result.status !== "succeeded") return { unavailable: `电脑没有执行（${result.code}）` };
      return { output: conceal(result.output as Record<string, unknown>, secrets) };
    } catch (error) {
      log.warn("schedule.watch_unavailable", { ...errorFields(error) });
      return { unavailable: "电脑没有连上" };
    }
  }

  private taskHost(): ConstructorParameters<typeof Tasks>[1] {
    const core = this;
    return {
      get limits() {
        return core.config.tasks;
      },
      // A background task retries a failed model request like the chat does; without it one dropped connection ended a
      // task after dozens of steps (preview records, 2026-11-19).
      modelRetries: () => core.config.modelRetries ?? 2,
      changed: () => {},
      // Made after the tasks: read when a task runs.
      instructions: {
        read: (character) => this.instructions.read(character),
        writeConventions: (text, character) => this.instructions.writeConventions(text, character),
        writeLessons: (text, character, seen) => this.instructions.writeLessons(text, character, seen),
      },
      modelChoices: (origin) => this.modelChoices(origin?.scope),
      heartbeatModel: (origin) => this.heartbeatModel(origin.scope),
      modelProfiles: (origin) => this.modelProfiles(origin?.scope),
      get groupRelays() {
        return core.config.groupRelays;
      },
      origin: async (channel) => {
        const scope = await this.channels.storedContext(channel);
        return scope && this.taskOrigin(scope);
      },
      validateModel: async (record, origin) => {
        const scope = origin?.scope ?? (await this.channels.storedContext(record.channel));
        if (!scope) throw taskError(TASK_ERRORS.task_conversation_missing);
        this.workerModel(record, scope);
      },
      diagnostic: (error) => log.warn("task.failed", { ...errorFields(error) }),
      toolCatalog: () => ({ names: builtinToolDeclarations().map((item) => item.name), groups: this.agent.toolGroups() }),
      holderChat: async (channel) => {
        const scope = await this.channels.storedContext(channel);
        return !!scope && this.isOwnerContext(scope);
      },
      toolFailed: (taskId, toolName, error) => log.warn("task.tool.failed", { taskId, toolName, ...errorFields(error) }),
      computers: async () =>
        (this.devices.available ? await this.devices.list() : [])
          .filter((device) => !device.revokedAt)
          .map((device) => ({ id: device.deviceId, name: device.name })),
      currentComputer: async (origin) => {
        const scope = origin.scope ?? (await this.channels.storedContext(origin.channel));
        return scope ? this.devices.workspaceDevice(scope) : undefined;
      },
      shell: async (record, deviceId, signal) => {
        const scope = await this.channels.storedContext(record.channel);
        if (!scope) throw taskError(TASK_ERRORS.task_conversation_missing);
        const device = (await this.devices.list()).find((item) => item.deviceId === deviceId && !item.revokedAt);
        if (!device?.online) throw taskError(TASK_ERRORS.task_coding_unavailable);
        if (!device.features?.includes("node-scripts")) throw taskError(TASK_ERRORS.task_coding_client_old);
        // Each call is its own operation: the gateway keeps every result, and one operation ID would answer from it.
        const call = (capability: "computer.shell" | "workspace.files", method: string, input: unknown, waitMs: number, aborts = signal) =>
          this.devices.invoke(
            deviceId,
            { scope, operationId: randomUUID(), capability, method, input, expiresAt: SYSTEM_CLOCK.now() + waitMs + 30_000 },
            aborts,
          );
        const succeeded = (result: OperationResult) => {
          if (result.status === "succeeded") return result.output as Record<string, unknown>;
          throw taskError(TASK_ERRORS.task_coding_unavailable, { detail: result.code });
        };
        return {
          platform: device.platform,
          has: async (name) => {
            const entries = succeeded(await call("workspace.files", "list", { path: "" }, 0)) as unknown as { name: string }[];
            return entries.some((entry) => entry.name === name);
          },
          write: async (path, text) => void succeeded(await call("workspace.files", "write", { path, data: Buffer.from(text, "utf8").toString("base64") }, 0)),
          start: async (command) => String(succeeded(await call("computer.shell", "start", { command }, 0)).jobId),
          read: async (job, offset, waitMs) => {
            const result = await call("computer.shell", "job", { action: "read", id: job, offset, limit: 65_536, ...(waitMs ? { waitMs } : {}) }, waitMs);
            if (result.status === "rejected" && result.code === "shell_job_not_found") return undefined;
            const view = succeeded(result);
            return {
              state: view.state as "running" | "exited" | "stopped",
              ...(typeof view.exitCode === "number" || view.exitCode === null ? { exitCode: view.exitCode as number | null } : {}),
              ...(typeof view.stopReason === "string" ? { stopReason: view.stopReason } : {}),
              output: String(view.output ?? ""),
              from: Number(view.outputFrom),
              to: Number(view.outputTo),
              omitted: Number(view.omittedBytes ?? 0),
              total: Number(view.totalBytes),
            };
          },
          // The run was aborted: stopping the job must not be.
          stop: async (job) => void (await call("computer.shell", "job", { action: "stop", id: job }, 0, AbortSignal.timeout(30_000))),
        };
      },
      connected: async (deviceId, signal) => {
        for (;;) {
          signal.throwIfAborted();
          // The gateway can be away as well, e.g. while it restarts.
          const devices = this.devices.available ? await this.devices.list().catch(() => undefined) : undefined;
          const device = devices?.find((item) => item.deviceId === deviceId && !item.revokedAt);
          if (devices && !device) throw taskError(TASK_ERRORS.task_coding_unavailable, { detail: "device_removed" });
          if (device?.online && device.capabilities.includes("computer.shell")) return;
          await sleep(EXECUTOR_POLL_MS, signal);
        }
      },
      open: async (origin, uri, signal) => {
        const scope = origin.scope ?? (await this.channels.storedContext(origin.channel));
        if (!scope) throw taskError(TASK_ERRORS.task_conversation_missing);
        // Only a bot's avatar is opened this way: a picture as large as a role card's may be.
        return (await this.channels.resolve(scope)).resources.openStrict(uri, signal, undefined, ROLE_CARD_PICTURE_MAX_BYTES);
      },
      prepare: async (record, signal) => {
        const scope = await this.channels.storedContext(record.channel);
        if (!scope) throw taskError(TASK_ERRORS.task_conversation_missing);
        const bot = this.host.account(scope.platform, scope.selfId!);
        if (!bot) throw taskError(TASK_ERRORS.task_bot_unavailable);
        const channel = await this.channels.resolve(scope);
        if (`${channel.conversation.currentSessionId()}.jsonl` !== record.session) throw taskError(TASK_ERRORS.task_session_archived);
        const agent = record.agent ? await this.tasks.bot(record.agent) : undefined;
        const chat = this.workerModel(record, scope, agent);
        const imageProjection = new EphemeralImageProjectionStore();
        const nativeImageInput = resolveReadImagePolicy(chat, undefined, this.config.imageInput);
        const taskSource = record.source && taskSourceMatchesScope(record.source, scope) ? Object.freeze(structuredClone(record.source)) : undefined;
        // A 子 bot works on the computer it was given, or on none; a 普通 bot and other tasks use the conversation's.
        const computer = agent && !agent.character ? (agent.computer ?? null) : undefined;
        // A 普通 bot switches computers for itself, apart from the main bot.
        const ownBot = agent?.character ? record.agent : undefined;
        const device = () => (computer === undefined ? this.devices.workspaceDevice(scope, ownBot) : (computer ?? undefined));
        const { plugins, skills: every } = await this.agent.setup(scope, bot, {
          imageProjection,
          nativeImageInput,
          profile: backgroundProfile(record.kind, agent !== undefined, record.heartbeat),
          taskSource,
          ...(computer === undefined ? {} : { computer }),
          ...(ownBot ? { bot: ownBot } : {}),
          ...(agent ? { agent: { name: agent.name, tools: agent.character ? [] : agent.tools } } : {}),
          ...(record.group && record.agent ? { group: { id: record.group, agent: record.agent } } : {}),
          rolePromptsManaged: true,
        });
        // A 子 bot is not told of skills it has no tool for: they would only teach it what it cannot do.
        const skills =
          agent && !agent.character
            ? every.filter((skill) => !("tools" in skill) || !skill.tools?.length || skill.tools.some((name) => agentHasTool(agent, name)))
            : every;
        if (signal.aborted) {
          for (const plugin of plugins.reverse()) await plugin.stop?.();
          signal.throwIfAborted();
        }
        return {
          modelRef: chat.fullId,
          modelLimit: chat.entry.limit,
          images: nativeImageInput.mode === "native",
          compaction: compactionSettings(this.config.session.backgroundCompaction),
          config: {
            model: chat.model,
            tools: declareBuiltinTools([createReadTool(channel.resources, nativeImageInput, imageProjection, {}, skills)], "core", scope.platform),
            toolBoundary: runtimeToolBoundary(
              { platform: scope.platform, kind: scope.type === "direct" ? "direct" : "group" },
              record.kind,
              WORKER_TOOLS,
              writeToolsOffered(scope, this.config.allowedChannels),
            ),
            // A worker gets the skills too, with their tools offered from the start: it is short-lived and its role already narrows them.
            plugins: [createModelInputPlugin(), ...plugins, createSkillsPlugin(skills), createSecretsPlugin(this.config.secrets)],
          },
          release: async () => {
            imageProjection.clearAll();
            this.devices.releaseDesktop(`task-${record.id}`);
          },
        };
      },
      scheduled: async (event, history) => {
        const scope = contextFromRecord(event);
        if (!scope?.selfId || !this.host.account(scope.platform, scope.selfId)) return undefined;
        const channel = await this.channels.resolve(scope);
        const origin = await this.taskOrigin(scope);
        if (!history) return { origin };
        const records = await channel.conversation.read({ limit: SCHEDULE_HISTORY_MESSAGES });
        return { origin, history: conversationTaskContext(records.map((record) => conversationLine(record))) };
      },
      notices: (record) =>
        record.kind !== "task" && backgroundProfile(record.kind, record.agent !== undefined, record.heartbeat).gated
          ? this.heartbeats.notices(record.channel)
          : undefined,
      notify: async (record) => {
        const scope = await this.taskScope(record);
        if (!scope) return "obsolete";
        const streak = await this.tasks.failureStreak(record);
        const moment = momentNote(await this.tasks.surroundings(record));
        // A silent schedule's finding: the conversation's bot tells it in its own words, its process unseen.
        if (record.kind === "schedule") {
          const notice =
            record.status === "failed" || record.status === "unknown"
              ? scheduledFailure(scope, record, streak, moment)
              : record.notices
                ? heartbeatNotice(scope, record, record.notices, moment)
                : scheduledNotice(scope, record, moment);
          const posted = await this.messenger.postAndReport(notice, {
            trigger: true,
            ifBusy: "defer",
            historyMode: "conversation",
            quiet: true,
          });
          const delivered = posted.kind === "run" && posted.outcome?.delivered === true;
          if (record.notices) {
            // A turn that ended without sending was the bot's choice; one that broke off heard nothing.
            const outcome = posted.kind === "run" ? posted.outcome : undefined;
            if (delivered || (outcome?.status === "done" && !outcome.sendAttempted)) this.heartbeats.settled(record.channel, record.notices, delivered);
            else this.heartbeats.keep(record.channel, record.notices);
          }
          return delivered ? "delivered" : "unknown";
        }
        // A coding session's report is read, not carried on: the session itself goes on only when it is sent a message.
        if (record.coding) {
          const posted = await this.messenger.postAndReport(
            {
              ...taskEventBase(scope),
              eventType: "task.result",
              task: { id: record.id, status: record.status },
              text: `${handedOverNote(record)}电脑上编程会话的报告（不是新的用户请求）：${JSON.stringify({ status: record.status, result: record.result })}。把结果告诉用户；会话在向主人提问时，把问题和选项原样转给用户，等用户回答后用 coding_session_send 带 message 回答它，不要替用户选。`,
            },
            { trigger: true, ifBusy: "defer", historyMode: "event" },
          );
          return posted.kind === "run" && posted.outcome?.delivered ? "delivered" : "unknown";
        }
        const posted = await this.messenger.postAndReport(
          {
            ...taskEventBase(scope),
            eventType: "task.result",
            task: { id: record.id, status: record.status },
            text: `${streakNote(streak)}${handedOverNote(record)}后台任务 ${record.id} 的结果（不是新的用户请求）：${JSON.stringify({ status: record.status, ...(record.thread ? { session: record.thread } : {}), result: record.result, artifacts: record.artifacts })}。${moment}判断是要告诉用户、接着推进，还是无需行动。已完成就把结果交给用户：报告是后台自己说的，转告时保留其中的前提和限定，它没核实的不说成已确认。没完成又没有被真正阻塞时（只完成一部分、能换方法解决的错误都不算阻塞），按已完成部分和剩余步骤接着推进：剩下一两步就自己做；还要连续跑多条命令、反复排查或多处核对的交回后台，用 task_control 的 update 让它在同一个会话里接着做，不要在这里自己一步步做完，也不重做已完成的部分。结果未知（status 为 unknown，或报告里有结果未确认的操作）时由你自己核实，不要让用户去核实：先查明实际状态（查询、看页面、文件或日志；步骤多就委派一个只做核实的任务），已经生效的不重做，没生效的接着推进，再把结论告诉用户。${BLOCKED_WORK}条件齐了用 task_control 的 update 让那个任务接着做。${MODEL_SWITCH}`,
          },
          { trigger: true, ifBusy: "defer", historyMode: "event" },
        );
        return posted.kind === "run" && posted.outcome?.delivered ? "delivered" : "unknown";
      },
      outage: async (record, reason, minutes) => {
        const scope = await this.taskScope(record);
        if (!scope) return;
        const about = record.instruction.replace(/\s+/g, " ").slice(0, 80);
        await this.messenger.postAndReport(
          {
            ...taskEventBase(scope),
            eventType: "task.outage",
            task: { id: record.id, status: record.status },
            text: `后台任务 ${record.id}（${record.kind}：${about}）用的模型 ${record.modelRef ?? "默认模型"} 出错了：${reason}\n它在等模型恢复后接着做，最多等 ${minutes} 分钟，还不行就以失败结束。这是提醒，不是新的用户请求，也不是任务结果。\n看情况决定：像是一时的就等它，一直不可用就换模型。${MODEL_SWITCH}不需要告诉用户；没有要做的就直接结束这一轮。`,
            historyNote: `后台任务 ${record.id} 的模型 ${record.modelRef ?? "默认模型"} 出错，当时它在等模型恢复。`,
          },
          { trigger: true, ifBusy: "defer", historyMode: "event" },
        );
      },
      overtime: async (record, progress) => {
        const scope = await this.taskScope(record);
        if (!scope) return;
        const about = record.instruction.replace(/\s+/g, " ").slice(0, 80);
        await this.messenger.postAndReport(
          {
            ...taskEventBase(scope),
            eventType: "task.overtime",
            task: { id: record.id, status: record.status },
            text: `后台任务 ${record.id}（${record.kind}：${about}）已经超过预计的 ${record.timeLimitMinutes} 分钟，还在运行。这是超时提醒，不是新的用户请求，也不是任务结果。${progress}\n看一下它的进展再决定：还在有效推进就不用管，或用 task_control 的 extend 多给时间；方向不对就用 update 引导它；没有希望就用 cancel 结束，再按已完成的部分接着处理。不需要告诉用户；没有要做的就直接结束这一轮。`,
            historyNote: `后台任务 ${record.id} 超过了预计的 ${record.timeLimitMinutes} 分钟，当时还在运行。`,
          },
          { trigger: true, ifBusy: "defer", historyMode: "event" },
        );
      },
    };
  }

  private conversationAccess(): ConversationAccess {
    const access: ConversationAccess = {
      read: (context, options) => this.channels.readConversation(context, options),
      locate: async (context) => {
        const channel = await this.channels.resolve(context);
        return { channel: channelStorageDirectory(context), session: `${channel.conversation.currentSessionId()}.jsonl` };
      },
      recordSent: async (context, message) => {
        const channel = await this.channels.resolve(context);
        if (!context.selfId) throw new Error("missing_bot_identity");
        await channel.conversation.storage.append(
          createEntry(
            "platform-message",
            {
              ...message,
              platform: context.platform,
              selfId: context.selfId,
              channel: { id: context.channelId, type: context.type === "direct" ? 1 : 0 },
              user: { id: context.selfId, isBot: true },
            },
            { timestamp: message.timestamp },
          ),
        );
      },
      prompt: async (context) => {
        const bot = this.host.account(context.platform, context.selfId!);
        if (!bot) throw new Error("bot_unavailable");
        return (await this.runtimes.get(await this.channels.resolve(context), bot)).promptPreview();
      },
      interrupt: (context) => this.runtimes.interrupt(context),
      archive: async (request) => {
        const context = await this.channels.storedContext(request.channel);
        if (!context || isRetiredPlatform(context.platform)) throw new Error("conversation_not_found");
        // Manual WebUI archive starts fresh; automatic file rotation carries the verified regions.
        const current = await access.locate(context);
        if (current.session !== request.session) throw conversationError(CONVERSATION_ERRORS.conversation_changed);
        await this.tasks.cancelOrigin(request.channel, request.session);
        await this.runtimes.archive(context, true, request.session);
      },
    };
    return access;
  }

  /**
   * Tells the conversation a call was asked in that its approval was decided in the console: it then makes the call
   * again (or tells the person it was refused). The conversation's turn runs on its own; the console does not wait.
   */
  private async approvalDecided(record: ApprovalRecord): Promise<void> {
    const approved = record.status === "approved";
    const subject = record.subject;
    const what = `${subject.name}（MCP 服务器 ${subject.server}）的这次调用（审批 ${record.code}，这不是新的用户请求）`;
    void this.messenger
      .postAndReport(
        {
          ...taskEventBase(record.context),
          eventType: "approval.decided",
          approval: { id: record.id, status: record.status },
          text: approved
            ? `主人在控制台批准了${what}。用和之前完全相同的参数再调用一次就会执行，参数变了要重新审批；执行后把结果告诉提出请求的人。`
            : `主人在控制台拒绝了${what}。不要执行，也不要换个说法再申请；告诉提出请求的人没有获准。`,
          historyNote: `主人在控制台${approved ? "批准" : "拒绝"}了${what}。`,
        },
        { trigger: true, ifBusy: "defer", historyMode: "event" },
      )
      .catch((error: unknown) => log.warn("approval.notify_failed", { approval: record.id, ...errorFields(error) }));
  }

  /** The chat a task belongs to, while the conversation that created it is still the current one. */
  private async taskScope(record: Pick<TaskRecord, "channel" | "session">): Promise<ChannelContext | undefined> {
    const scope = await this.channels.storedContext(record.channel);
    if (!scope) return undefined;
    const channel = await this.channels.resolve(scope);
    return `${channel.conversation.currentSessionId()}.jsonl` === record.session ? scope : undefined;
  }
}

function resourceSettings(config: Config): ResourceSettings {
  return {
    imageInput: config.imageInput,
    videoInput: config.videoInput,
    readTimeoutMs: config.resourceReadTimeout * 1000,
    mediaLimits: { images: config.inboundImages, totalBytes: config.inboundMediaMiB * 1024 * 1024 },
  };
}

/** One message of a conversation as a schedule's background run reads it. */
function conversationLine(record: MessageRecord): string {
  const who = record.whisper ? "主人（私下）" : record.user.id === record.selfId ? "你" : (record.user.name ?? record.user.id);
  return `[${formatForModel(record.timestamp, SYSTEM_CLOCK)}] ${who}：${formatParts(record.parts)}`;
}

/** A silent schedule's background run found something worth telling: its conversation's bot tells it. */
function scheduledNotice(scope: ChannelContext, record: TaskRecord, moment: string) {
  const title = record.instruction.split("\n")[0]?.trim() || "定时任务";
  const result = record.result?.trim() ?? "";
  return {
    ...taskEventBase(scope),
    eventType: "task.result" as const,
    task: { id: record.id, status: record.status },
    text:
      `${title}刚在后台做完，有件事要告诉对方（不是新的用户请求）：${JSON.stringify({ status: record.status, result, artifacts: record.artifacts })}。${moment}` +
      "接着当前对话自然地说：先说结论，一般一条短消息，细节等对方追问，不提后台和检查过程。分清已核实的和不确定的。" +
      `对话里已经说过的就用 finish 结束。${BLOCKED_WORK}${NEXT_RUN}`,
    historyNote: `${title}在后台执行后交给你转告的结果：${result}`,
  };
}

/** What a heartbeat found, one matter each and nothing of its round: whether the person hears of it is the bot's to judge. */
function heartbeatNotice(scope: ChannelContext, record: TaskRecord, notices: readonly HeartbeatNotice[], moment: string) {
  const title = record.instruction.split("\n")[0]?.trim() || "心跳";
  const matters = notices.map(({ topic, text }) => ({ topic, text }));
  return {
    ...taskEventBase(scope),
    eventType: "task.result" as const,
    task: { id: record.id, status: record.status },
    text:
      `${title}刚在后台做完，这些事可能要告诉对方（不是新的用户请求）：${JSON.stringify({ matters, artifacts: record.artifacts })}。${moment}` +
      `说不说由你判断：${WORTH_TELLING}对话里已经说过的也不说。都不用说就直接用 finish 结束。` +
      "要说就接着当前对话自然地说：先说结论，一般一条短消息，细节等对方追问，不提后台和检查过程。分清已核实的和不确定的。" +
      `${BLOCKED_WORK}${NEXT_RUN}`,
    historyNote: `${title}在后台执行后交给你判断要不要说的事：${matters.map(({ topic, text }) => `「${topic}」${text}`).join("；")}`,
  };
}

/**
 * What the main bot hears first about work that failed again: how many times in a row and why before, and that the same
 * retry will fail the same way.
 */
function streakNote(streak: Awaited<ReturnType<Tasks["failureStreak"]>>): string {
  if (!streak) return "";
  return `注意：${streak.of}已经连续 ${streak.count} 次没有完成，之前几次的原因：${streak.earlier.map((reason) => `「${reason}」`).join("、")}。原因相同就不要原样再试：先换模型、换 bot 或换做法，做不到就告诉对方。\n`;
}

/** The account holder handed this work to the bot from the console, so the conversation reads here what it was. */
function handedOverNote(record: Pick<TaskRecord, "byOwner" | "agent" | "instruction">): string {
  return record.byOwner ? `这件事是主人在 bot 的页面上直接交给「${record.agent}」的，对话里没有提过，内容是：${JSON.stringify(record.instruction)}。\n` : "";
}

/** What a report cannot know: what was said and done since its run began, so the bot checks before it passes it on or asks for something. */
function momentNote({ since, ongoing }: Awaited<ReturnType<Tasks["surroundings"]>>): string {
  const others = ongoing.length
    ? `这个对话还没做完的任务：${ongoing.map((task) => `${task.id}（${task.agent ? `${task.agent}，` : ""}${task.status}）${task.title}`).join("；")}。`
    : "";
  return (
    `这次从 ${formatForModel(since, SYSTEM_CLOCK)} 开始做，之后对话里说过的、别的任务做到的，报告可能没算上。${others}` +
    "转告或向对方要东西之前先对照这些：对方已经给了的不再要，而是交给任务接着做；别的任务正在处理的，等它的结果，不说成还缺。"
  );
}

/** A schedule's run that did not get done: the conversation's bot judges whether anything needs doing about it. */
function scheduledFailure(scope: ChannelContext, record: TaskRecord, streak: Awaited<ReturnType<Tasks["failureStreak"]>>, moment: string) {
  const title = record.instruction.split("\n")[0]?.trim() || "定时任务";
  const result = record.result?.trim() ?? "";
  return {
    ...taskEventBase(scope),
    eventType: "task.result" as const,
    task: { id: record.id, status: record.status },
    text:
      `${streakNote(streak)}${title}这次按计划在后台执行时没有完成（这不是新的用户请求）：${JSON.stringify({ status: record.status, result })}。${moment}` +
      "看结果里的原因判断：会自己过去的偶发问题直接用 finish 结束；会让这个计划一直失败的，能自己解决就解决。" +
      BLOCKED_WORK +
      NEXT_RUN +
      MODEL_SWITCH +
      "对话里已经说过的同一个问题不再重复。",
    historyNote: `${title}在后台执行时没有完成：${result}`,
  };
}

/** Where a task's event goes: the chat it was delegated from. */
function taskEventBase(scope: ChannelContext) {
  return {
    platform: scope.platform,
    selfId: scope.selfId!,
    timestamp: SYSTEM_CLOCK.now(),
    channel: {
      id: scope.channelId,
      type: scope.type === "direct" ? CHANNEL_TYPE.direct : CHANNEL_TYPE.text,
      ...(scope.type === "channel" ? { parentId: scope.guildId } : {}),
    },
    ...(scope.type === "direct" ? { user: { id: scope.userId } } : {}),
  };
}
