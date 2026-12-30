import { join } from "node:path";

import {
  AgentBusyError,
  AgentRequestProjection,
  createAgent,
  createEventEntry,
  createFileToolJournal,
  createInternalEvent,
  type Agent,
  type AgentDiagnostic,
  type AgentEntry,
  type AgentHistoryMode,
  type AgentInternalEvent,
  type AgentTool,
  type AgentToolSet,
  type AgentTurnStream,
  type InputReceivedEvent,
  type TurnAdmittedEvent,
  type TurnSettledEvent,
} from "@yesimbot/agent-runtime";
import { builtinToolCapability, channelStorageDirectory } from "@yesimbot/contracts";
import { isOwnerChat } from "@yesimbot/contracts/platforms";
import { AppError, errorFields, newId, serialize, type Logger, systemClock, type Clock } from "@yesimbot/foundation";
import type { AssistantContent } from "ai";

import { isWebChatAccount, type ChatAccount } from "../accounts.js";
import { createContextWorkspaceTools, createFinishTool, createReadTool, type DeliveredNotice, type SendFailedNotice } from "../agents/tools.js";
import type { WillReservationOutcome, WillState } from "../agents/will.js";
import { type ChannelContext, deriveChannelKey } from "../channels/index.js";
import { isOwnerConversation } from "../channels/owner.js";
import { createInternalHistoryProjectionPlugin } from "../conversations/internal-history.js";
import { createReplyJournalHistoryPlugin } from "../conversations/reply-journal.js";
import type { CoreEventBus } from "../events.js";
import type { MessageBatchInput } from "../message-batches/index.js";
import {
  CHANNEL_TYPE,
  createEvent,
  createMessage,
  isMessage,
  isMessageRecord,
  type ChannelType,
  type Event,
  type EventRecord,
  type Message,
  type MessageRecord,
} from "../messages/index.js";
import { createSecretsPlugin } from "../secrets/index.js";
import { DeferredSkillTools } from "../skills/deferred.js";
import { createSkillsPlugin } from "../skills/index.js";
import { runtimeToolBoundary } from "../tasks/tool-execution.js";
import { declareBuiltinTools, protectPluginTools } from "../tool-policy.js";
import { toolOutputBudget } from "../tools/output-budget.js";
import { writeToolsOffered } from "../tools/writes.js";
import { AdmissionGate } from "./admission.js";
import { ContextAssembler, type PromptPreview } from "./context-assembler.js";
import { contextThresholds } from "./context-policy.js";
import { ContextWorkspace } from "./context-workspace.js";
import { RUNTIME_ERRORS } from "./errors.js";
import { conversationLogger } from "./log.js";
import { createLongTurnPlugin, type LongTurnPlugin } from "./long-turn.js";
import { MediaProjections } from "./media-projection.js";
import { createModelInputPlugin, findQuotedHistory, mergeAdjacentUserMessages } from "./model-input.js";
import { cardReminder, corePromptSections, REPLY_MISSING } from "./prompt.js";
import { unfinishedInputs } from "./recovery.js";
import { reviewBeforeRegion } from "./region-review.js";
import { ReplyDelivery } from "./reply-delivery.js";
import { TurnAnnouncer } from "./turn-announcer.js";
import { TurnLedger, type TurnDeliveryTracker } from "./turn-ledger.js";
import { LATE_START_MS, TurnStopwatch } from "./turn-timing.js";
import type { ChannelRuntimeOptions, PostOptions, RuntimeResult, TurnOutcome } from "./types.js";

export class ChannelRuntime {
  public readonly context: ChannelContext;
  public readonly selfId: string;

  private readonly agent: Agent;
  private readonly assembler: ContextAssembler;
  private readonly contextWorkspace: ContextWorkspace;
  private readonly longTurn: LongTurnPlugin;
  private readonly media: MediaProjections;
  private readonly logger: Logger;
  private readonly clock: Clock;
  private readonly admission: AdmissionGate;
  private readonly ledger: TurnLedger;
  private readonly announcer: TurnAnnouncer;
  private readonly queueKey = newId();
  private readonly streams = new Set<Promise<void>>();
  /** When each chat message reached this runtime. */
  private readonly arrivals = new WeakMap<Message | Event, number>();
  private readonly skillTools: DeferredSkillTools;
  private stopped = false;
  private stopTask: Promise<void> | undefined;
  private readonly replies: ReplyDelivery;

  public constructor(
    private readonly events: CoreEventBus,
    private readonly options: ChannelRuntimeOptions,
  ) {
    this.context = options.channel.context;
    this.selfId = options.bot.selfId;
    this.media = new MediaProjections(
      options.imageProjection,
      options.videoProjection,
      options.channel.resources,
      (turnId) => !this.stopped && this.agent.getActiveTurnId() === turnId,
    );
    this.logger = conversationLogger("yesimbot.channel-runtime", deriveChannelKey(this.context));
    this.clock = options.clock ?? systemClock();
    this.announcer = new TurnAnnouncer(events, this.context, this.logger);
    this.ledger = new TurnLedger({
      agent: () => this.agent,
      will: options.will,
      logger: this.logger,
    });
    this.admission = new AdmissionGate({
      options,
      context: this.context,
      selfId: this.selfId,
      logger: this.logger,
      ledger: this.ledger,
      agent: () => this.agent,
      observe: (input) => this.agent.observe(input),
      state: () => this.state(),
      schedule: (task) => this.schedule(task),
      stopped: () => this.stopped,
      startAdmitted: (input, reservationId, batchInputs) => this.startAdmitted(input, reservationId, batchInputs),
    });
    this.replies = new ReplyDelivery({
      options,
      web: this.webOutput && isWebChatAccount(options.bot),
      clock: this.clock,
      logger: this.logger,
      stopped: () => this.stopped,
      turnAllowed: (turnId) =>
        !this.stopped && !this.ledger.isSilent(turnId) && this.agent.getActiveTurnId() === turnId && (options.replyStillCurrent?.() ?? true),
      onDelivered: (notice) => this.announceDelivered(notice),
      onFailed: (notice) => this.announceSendFailed(notice),
    });
    this.skillTools = new DeferredSkillTools(options.skills ?? [], options.residentSkillTools === true);
    const tools: AgentToolSet = [
      ...this.replies.tools,
      createReadTool(
        options.channel.resources,
        options.readImagePolicy,
        this.media.images,
        options.readVideoPolicy?.mode === "native" && this.media.videos
          ? {
              policy: {
                mode: "native",
                reserve: (turnId) => this.media.reserveVideoRead(turnId),
                release: (turnId) => this.media.releaseVideoRead(turnId),
              },
              projection: this.media.videos,
            }
          : undefined,
        this.skillTools.skills,
      ),
      createFinishTool({ innerThought: options.config.customInnerThought === true }),
    ];
    const channelKey = deriveChannelKey(this.context);
    this.longTurn = createLongTurnPlugin({
      trigger: contextThresholds(options.config.session.magicContext).trigger,
      keptResults: options.config.session.magicContext.keptToolResults,
      delegation: options.tasks !== undefined,
    });
    const projection = new AgentRequestProjection();
    this.contextWorkspace = new ContextWorkspace(options.channel.conversation, projection, {
      config: options.config.session.magicContext,
      model: options.model,
      historianModel: options.historianModel ?? options.model,
      historianFallbackModel: options.historianFallbackModel,
      modelLimit: options.contextModelLimit,
      resolveModelLimit: options.resolveContextModelLimit,
      resolveModelOutput: options.resolveModelOutput,
      ...(options.historyProjection === "gemini-native" ? { mergeMessages: mergeAdjacentUserMessages } : {}),
      onDiagnostic: (metadata) => {
        const failed = metadata.event === "historian.failed" || metadata.event === "historian.retry" || metadata.event === "maintenance.failed";
        if (failed) this.logger.warn("runtime.context_budget", metadata);
        else this.logger.debug("runtime.context_budget", metadata);
      },
      onBackgroundSettled: () => this.scheduleArchiveCheck(),
      reviewBeforeRegion: (input) => this.reviewBeforeRegion(input),
    });
    tools.push(...createContextWorkspaceTools(this.contextWorkspace));
    const modelInput = createModelInputPlugin({
      ...(options.directImageInput ? { images: { resolveImage: (assetId, signal) => this.media.resolveInputImage(assetId, signal) } } : {}),
      quotedHistory: (message, context) => findQuotedHistory(message, context, (match) => this.contextWorkspace.store.locate(match)),
    });
    this.assembler = new ContextAssembler(
      corePromptSections({
        channel: this.context,
        selfId: this.selfId,
        accountName: options.bot.name,
        customInnerThought: options.config.customInnerThought,
        roleProfile: options.roleProfile,
      }),
      [
        ...[modelInput, this.longTurn, ...options.plugins].flatMap((plugin) => plugin.context ?? []),
        ...cardReminder(options.roleProfile?.postHistoryInstructions),
      ],
    );
    const conversation = {
      platform: this.context.platform,
      kind: this.context.type === "direct" ? ("direct" as const) : ("group" as const),
      owner: isOwnerConversation(this.context, options.config.ownerAccounts),
    };
    this.agent = createAgent({
      id: channelKey,
      toolJournal: createFileToolJournal(join(options.channel.resources.path, "tool-journals", options.channel.conversation.currentSessionId())),
      model: options.model,
      maxRetries: options.config.modelRetries,
      requestProjection: projection,
      beforeModelRequest: async (context) => {
        const from = this.clock.now();
        const messages = await this.contextWorkspace.guard(context);
        this.ledger.trackerOf(context.turnId)?.stopwatch?.prepared(from, this.clock.now());
        this.skillTools.see(messages);
        return messages;
      },
      maxOutputTokens: (model) => this.contextWorkspace.outputLimit(model),
      onModelUsage: ({ turnId, stepNumber, inputTokens }) => {
        this.longTurn.observe(turnId, inputTokens);
        this.contextWorkspace.observeUsage(turnId, stepNumber, inputTokens);
      },
      ...(this.webOutput
        ? {
            beforeToolPreamble: async ({ turnId, text, toolName }: { turnId: string; text: string; toolName: string }) => {
              // Sending is not an activity: the message itself appears.
              if (
                toolName === "send_message" ||
                this.stopped ||
                this.ledger.isSilent(turnId) ||
                this.announcer.isQuiet(turnId) ||
                this.agent.getActiveTurnId() !== turnId ||
                !(options.replyStillCurrent?.() ?? true)
              )
                return;
              this.announcer.markWebActivity(turnId);
              this.announcer.announce(turnId, true, (text.trim() || `正在使用 ${toolName}…`).slice(0, 240));
            },
          }
        : {}),
      // Every platform delivers only through send_message; web chat also shows the pre-tool sentence as transient activity.
      requireTerminalTool: true,
      terminalReminder: REPLY_MISSING,
      // A turn that runs out of steps says where it got to before it ends, instead of going silent.
      ...(options.config.maxSteps === undefined ? {} : { maxSteps: options.config.maxSteps }),
      stepLimitReportTools: ["send_message"],
      onStepLimit: ({ turnId, steps }) => this.logger.warn("runtime.step_limit", { turnId, steps }),
      ...(options.toolChoice ? { toolChoice: options.toolChoice } : {}),
      storage: options.channel.conversation.storage,
      systemPrompt: () => this.assembler.system(),
      tools: declareBuiltinTools(tools, "core", this.context.platform),
      providerTools: Object.fromEntries(
        Object.entries(options.providerTools ?? {}).map(([name, tool]) => [
          name,
          {
            ...tool,
            capability: builtinToolCapability("provider", name) ?? (tool as unknown as AgentTool).capability,
          },
        ]),
      ),
      toolBoundary: runtimeToolBoundary(conversation, "main", [], writeToolsOffered(this.context, options.config.allowedChannels)),
      plugins: [
        createReplyJournalHistoryPlugin(),
        this.admission.plugin(),
        this.replies.plugin(),
        {
          name: "core.context-workspace",
          enforce: "pre" as const,
          transformEntries: (entries: readonly AgentEntry[]) => {
            this.contextWorkspace.capture(entries);
          },
          onTurnFinish: (result: import("@yesimbot/agent-runtime").TurnResult) => {
            this.contextWorkspace.finish(result);
          },
        },
        createInternalHistoryProjectionPlugin(options.historyProjection ?? "default", projection),
        modelInput,
        this.media.plugin(),
        this.ledger.silentTurnPlugin(),
        ...options.plugins,
        createSkillsPlugin(this.skillTools.skills, this.skillTools.any),
        ...this.skillTools.plugins(),
        ...(options.tasks
          ? [
              protectPluginTools(
                options.tasks.plugin({
                  scope: this.context,
                  channel: channelStorageDirectory(this.context),
                  // Read on each use: an oversized file rotates under this runtime.
                  get session() {
                    return `${options.channel.conversation.currentSessionId()}.jsonl`;
                  },
                }),
                conversation,
                "core",
              ),
            ]
          : []),
        toolOutputBudget(join(options.channel.resources.path, "tool-outputs")),
        this.longTurn,
        this.assembler.plugin(),
        // Last, so it wraps every tool the others brought.
        createSecretsPlugin(options.config.secrets),
      ],
    });
  }

  private get modelName(): string {
    const { model } = this.options;
    return typeof model === "string" ? model : model.modelId;
  }

  private get webOutput(): boolean {
    return isOwnerChat(this.context.platform, this.context.type);
  }

  /** The account this runtime speaks through; a different account means a new runtime. */
  public get account(): ChatAccount {
    return this.options.bot;
  }

  public async init(): Promise<void> {
    await this.agent.init();
    if (this.stopped) return;

    await this.admission.setup();
    await this.schedule(() => this.recover());
  }

  /**
   * Takes up what the last process left undone here (a restart, a deploy): inputs a turn was answering when it was cut
   * off get a turn again, and inputs never decided on go through admission again. Nothing is appended twice.
   */
  private async recover(): Promise<void> {
    if (this.stopped) return;
    const { unanswered, undecided, conversation } = unfinishedInputs(await this.options.channel.conversation.storage.read());
    if (!unanswered.length && !undecided.length) return;
    this.logger.info("runtime.recovered", { unanswered: unanswered.length, undecided: undecided.length });
    const inputs = unanswered.map((entry) => this.agent.adopt(entry) as Message | Event);
    if (inputs.length) await this.startAdmitted(inputs.at(-1)!, undefined, inputs, conversation);
    for (const entry of undecided) await this.admit(this.agent.adopt(entry) as Message | Event);
  }

  /** One entry of the conversation's admission journal (`recovery.ts` reads it); a failed write is logged, never fatal. */
  private async journal(event: InputReceivedEvent | TurnAdmittedEvent | TurnSettledEvent): Promise<void> {
    try {
      await this.options.channel.conversation.storage.append(createEventEntry(createInternalEvent(event)));
    } catch (cause) {
      this.logger.warn("runtime.journal_write_failed", { type: event.type, cause });
    }
  }

  public handle(record: MessageRecord | EventRecord): Promise<RuntimeResult> {
    const receivedAt = this.clock.now();
    return this.schedule(async () => {
      this.assertOpen();
      const input = await this.commit(record);
      if (isMessage(input)) this.arrivals.set(input, receivedAt);
      await this.journal({ type: "input.received", inputId: input.id });
      return this.admit(input);
    });
  }

  /** Holds the input for the message batch, or asks Will whether it starts a turn. Runs inside the runtime's queue. */
  private async admit(input: Message | Event): Promise<RuntimeResult> {
    if (this.admission.batching && this.admission.enqueue(input)) {
      this.logger.debug("runtime.handle", {
        eventId: input.id,
        eventType: isMessage(input) ? "message" : "event",
        decision: "batched",
        result: "wait",
        activeTurnId: this.state().activeTurnId,
      });
      return { kind: "wait" as const, eventId: input.id };
    }
    if (this.options.will.decideBatch) {
      const batchDecision = await this.admission.decideBatch([input]);
      if (batchDecision.decision === "wait") this.agent.observe(input);
      const result =
        batchDecision.decision === "wait" ? { kind: "wait" as const, eventId: input.id } : await this.admission.startBatchDecision([input], batchDecision);
      this.logger.debug("runtime.handle", {
        eventId: input.id,
        eventType: isMessage(input) ? "message" : "event",
        decision: batchDecision.decision,
        result: result.kind,
        activeTurnId: this.state().activeTurnId,
      });
      return result;
    }
    const decision = await this.admission.decide(input);
    if (decision === "wait") this.agent.observe(input);
    const result = decision === "wait" ? { kind: "wait" as const, eventId: input.id } : await this.startAdmitted(input);
    this.logger.debug("runtime.handle", {
      eventId: input.id,
      eventType: isMessage(input) ? "message" : "event",
      decision,
      result: result.kind,
      activeTurnId: this.state().activeTurnId,
    });
    return result;
  }

  /** Posts an event, or the account holder's private word, and starts a turn on it without asking Will. */
  public post(event: EventRecord | MessageRecord, options: PostOptions = {}): Promise<RuntimeResult> {
    const trigger = options.trigger ?? true;
    const ifBusy = options.ifBusy ?? "defer";
    return this.schedule(async () => {
      this.assertOpen();
      if (trigger && ifBusy === "reject" && this.agent.getActiveTurnId() !== null) throw new AgentBusyError();
      const input = await this.persist(event, trigger);
      await this.archiveIfOversize();
      const silent = options.delivery === "silent";
      const result = !trigger
        ? { kind: "wait" as const, eventId: input.id }
        : this.start(input, false, ifBusy, silent, undefined, options.historyMode, [], options.onTurnStart, false, options.quiet === true);
      if (options.durable && result.kind !== "wait") {
        await this.journal({ type: "input.received", inputId: input.id, ...(options.historyMode === "conversation" ? { conversation: true as const } : {}) });
        await this.journal({ type: "turn.admitted", turnId: result.turnId, inputIds: [input.id] });
      }
      this.logger.debug("runtime.post", {
        eventId: input.id,
        eventType: isMessageRecord(event) ? "whisper" : event.eventType,
        trigger,
        ifBusy,
        silent,
        quiet: options.quiet === true,
        result: result.kind,
      });
      return result;
    });
  }

  public wait(): Promise<void> {
    return this.agent.wait();
  }

  /** A turn is running or queued. */
  public busy(): boolean {
    return !this.stopped && !this.agent.isIdle();
  }

  /** What this conversation's model receives, section by section, as frozen when its runtime started. */
  /** The user asked to stop: abort the running turn only. The runtime stays; the next message starts a new turn. */
  public async interruptActiveTurn(): Promise<boolean> {
    if (this.stopped || this.agent.getActiveTurnId() === null) return false;
    await this.agent.interrupt("user-stop");
    return true;
  }

  public async promptPreview(): Promise<PromptPreview> {
    const snapshot = await this.agent.promptSnapshot();
    return this.assembler.preview({ plugins: snapshot.plugins, tools: snapshot.tools });
  }

  public stop(): Promise<void> {
    if (this.stopTask) return this.stopTask;
    this.contextWorkspace.stop();
    this.logger.warn("runtime.stop_requested", {
      platform: this.context.platform,
      channelId: this.context.channelId,
      selfId: this.selfId,
      activeTurnId: this.agent.getActiveTurnId(),
      reason: "stop",
    });
    this.stopped = true;
    this.media.clearVideos();
    this.replies.invalidate();
    this.ledger.clearPending();
    this.stopTask = this.admission.stop().then(() =>
      this.schedule(async () => {
        await this.agent.interrupt("stop");
        await this.agent.stop();
        await this.replies.settle();
        await Promise.allSettled([...this.streams]);
      }),
    );
    return this.stopTask;
  }

  private async persist(record: MessageRecord | EventRecord, deferred = false): Promise<Message | Event> {
    const input = isMessageRecord(record) ? createMessage(record) : createEvent(record);
    await this.agent.append(input, { deferred });
    this.events.emit(isMessage(input) ? "yesimbot/message" : "yesimbot/event", input as never);
    return input;
  }

  private async commit(record: MessageRecord | EventRecord): Promise<Message | Event> {
    const input = await this.persist(record, true);
    await this.archiveIfOversize();
    return input;
  }

  /**
   * A new message never cuts the running model request. While the running conversation turn has not replied, it goes
   * to that turn's next request and the reply being written still goes out; after the reply, or behind a background or
   * event turn, it waits in one queued turn, which later messages update so it starts on the latest ones.
   */
  private async startAdmitted(
    input: MessageBatchInput,
    reservationId?: string,
    batchInputs: readonly MessageBatchInput[] = [],
    conversation = false,
  ): Promise<RuntimeResult> {
    const message = [input, ...batchInputs].some(isMessage);
    const inputIds = [...new Set([...batchInputs, input].map((candidate) => candidate.id))];
    const coalesced = message ? await this.ledger.joinPending(input, batchInputs, reservationId) : undefined;
    if (coalesced) {
      if (coalesced.kind !== "wait") await this.journal({ type: "turn.admitted", turnId: coalesced.turnId, inputIds });
      return coalesced;
    }
    // An event alone keeps its policy: it joins a private chat's turn and waits for its own turn in a group.
    const ifBusy = message || this.context.type === "direct" ? "join" : "defer";
    const result = this.start(input, true, ifBusy, false, reservationId, message || conversation ? "conversation" : undefined, batchInputs, undefined, message);
    if (result.kind !== "wait") await this.journal({ type: "turn.admitted", turnId: result.turnId, inputIds });
    if (result.kind === "join" && reservationId) {
      await this.ledger.settleReservation(reservationId, { kind: "release", turnId: result.turnId, reason: "joined-active-turn" });
    }
    return result;
  }

  private announceDelivered(notice: DeliveredNotice): void {
    if (notice.channelId !== this.context.channelId || !notice.messageId) return;
    this.ledger.trackerOf(notice.turnId)?.stopwatch?.replied(this.clock.now());
    this.ledger.recordDelivered(notice.turnId, notice.messageId);
    this.events.emit("yesimbot/delivered", {
      platform: this.context.platform,
      selfId: this.selfId,
      channel: { id: this.context.channelId, type: this.channelType() },
      messageId: notice.messageId,
      turnId: notice.turnId,
      text: notice.text,
    });
  }

  /**
   * Keeps a failed model request in the conversation without starting a turn, so the next one knows why nothing was
   * said (preview, 2026-12-20: refused screenshots were sent again and again, the bot never hearing why).
   */
  private recordModelFailure(turnId: string, message: string): void {
    const text = `你上一轮的模型请求失败了，没有回复出去：${message}`;
    const record = {
      eventType: "turn.failed",
      platform: this.context.platform,
      selfId: this.selfId,
      channel: { id: this.context.channelId, type: this.channelType() },
      timestamp: this.clock.now(),
      text,
      historyNote: text,
      turn: { id: turnId },
    } satisfies EventRecord<"turn.failed">;
    this.post(record, { trigger: false }).catch((error: unknown) => this.logger.warn("runtime.failure_note_failed", { turnId, ...errorFields(error) }));
  }

  /** Surfaces send failures to operators; the model already received them as the tool result. */
  private announceSendFailed(notice: SendFailedNotice): void {
    this.events.emit(
      "yesimbot/event",
      createEvent({
        eventType: "delivery.failed",
        platform: this.context.platform,
        selfId: this.selfId,
        channel: { id: notice.channelId, type: this.channelType() },
        timestamp: this.clock.now(),
        text: "delivery failed",
        delivery: {
          turnId: notice.turnId,
          messageId: "",
          segmentIndex: notice.failedAt + 1,
          segmentTotal: notice.total,
          error: notice.error,
        },
      }),
    );
  }

  private channelType(): ChannelType {
    return this.context.type === "direct" ? CHANNEL_TYPE.direct : CHANNEL_TYPE.text;
  }

  private start(
    input: Message | Event,
    passive: boolean,
    ifBusy: "defer" | "join" | "reject",
    silent = false,
    reservationId?: string,
    historyMode?: AgentHistoryMode,
    batchInputs: readonly MessageBatchInput[] = [],
    onTurnStart?: PostOptions["onTurnStart"],
    ordinaryChat = false,
    quiet = false,
  ): RuntimeResult {
    const contextMessages = batchInputs.filter((candidate) => candidate !== input);
    const batchOptions = contextMessages.length ? { contextMessages } : {};
    const hasUserInput = isMessage(input) || contextMessages.some(isMessage);
    const turnHistoryMode = historyMode ?? (hasUserInput ? "conversation" : "event");
    const route = this.admission.route(ifBusy, hasUserInput);
    let stream: AgentTurnStream;
    try {
      if (route) {
        this.agent.send(input, { ifBusy: "join", ...batchOptions });
        for (const joined of [input, ...contextMessages]) if (isMessage(joined)) route.tracker?.awaiting.add(joined.id);
        return { kind: "join", eventId: input.id, turnId: route.join };
      }
      stream = this.agent.run(input, {
        ifBusy: ifBusy === "join" ? "defer" : ifBusy,
        historyMode: turnHistoryMode,
        ...batchOptions,
      });
    } catch (cause) {
      for (const message of [input, ...contextMessages]) this.agent.observe(message);
      throw cause;
    }
    const arrivals = [input, ...contextMessages].flatMap((message) => this.arrivals.get(message) ?? []);
    const tracker: TurnDeliveryTracker = {
      ...(arrivals.length && !silent ? { stopwatch: new TurnStopwatch(Math.min(...arrivals), this.clock.now()) } : {}),
      acceptsUserInput: hasUserInput && !silent && turnHistoryMode === "conversation",
      delivered: false,
      awaiting: new Set(),
      sending: false,
      active: true,
      settled: false,
      ...(reservationId ? { reservationId } : {}),
    };
    const queued = this.agent.getActiveTurnId() !== stream.turnId;
    if (stream.turnId) {
      this.ledger.bind(tracker, stream.turnId);
      if (ordinaryChat && queued) this.ledger.setPending(stream.turnId, tracker);
    }
    const outcome = this.consume(stream, passive, silent, tracker, onTurnStart, quiet);
    const task = outcome.then(() => undefined);
    this.streams.add(task);
    void task.finally(() => this.streams.delete(task));
    return { kind: "run", eventId: input.id, turnId: stream.turnId, done: task, outcome, ...(queued ? { queued } : {}) };
  }

  private async consume(
    stream: AsyncIterable<AgentInternalEvent>,
    passive: boolean,
    silent: boolean,
    tracker: TurnDeliveryTracker,
    onTurnStart?: PostOptions["onTurnStart"],
    quiet = false,
  ): Promise<TurnOutcome> {
    let consumeFailed = false;
    let terminal: "done" | "failed" | "aborted" | undefined;
    let turnId = "";
    // The failed turn and why, told to whoever it was answering when nothing was sent.
    let failure: { turnId: string; text: string } | undefined;
    // Activity is announced per started turn, independent of delivery-tracker binding, so every
    // announced start is cleared exactly once even when the tracker rejects a mismatched turn ID.
    const started = new Set<string>();
    try {
      for await (const event of stream) {
        if ("turnId" in event) {
          this.ledger.bind(tracker, event.turnId);
          turnId = tracker.turnId ?? turnId;
        }
        tracker.stopwatch?.see(event);
        if (event.type === "turn.queued") continue;
        if (event.type === "turn.start") {
          if (onTurnStart && !started.has(event.turnId)) {
            // Observation must not hold up execution, and both sync and async failures are visible.
            try {
              void Promise.resolve(onTurnStart({ turnId: event.turnId, startedAt: new Date(this.clock.now()).toISOString() })).catch((cause) => {
                this.logger.warn("runtime.turn_start_observer_failed", { turnId: event.turnId, cause });
              });
            } catch (cause) {
              this.logger.warn("runtime.turn_start_observer_failed", { turnId: event.turnId, cause });
            }
          }
          started.add(event.turnId);
          if (quiet) this.announcer.markQuiet(event.turnId);
          this.announcer.announce(event.turnId, true);
          if (silent) this.ledger.markSilent(event.turnId);
          const waitedMs = tracker.stopwatch?.waitedMs ?? 0;
          if (waitedMs > LATE_START_MS) this.logger.warn("runtime.turn.late_start", { turnId: event.turnId, waitedMs });
          this.logger.debug("runtime.turn.start", { turnId: event.turnId, silent });
          continue;
        }
        if (event.type === "turn.step") {
          if (this.announcer.takeWebActivity(event.turnId)) this.announcer.announce(event.turnId, true);
          this.logger.debug("runtime.turn.step", {
            turnId: event.turnId,
            stepNumber: event.step,
            finishReason: event.finishReason,
            usage: event.usage,
            reasoningText: event.reasoningText === undefined ? undefined : event.reasoningText.slice(0, 1000),
          });
          continue;
        }
        if (event.type === "turn.done") {
          terminal = "done";
          tracker.active = false;
          this.logger.debug("runtime.turn.done", { turnId: event.turnId });
          continue;
        }
        if (event.type === "tool.start") {
          if (event.toolName === "send_message") tracker.sendAttempted = true;
          this.logger.debug("runtime.tool.start", { turnId: event.turnId, toolName: event.toolName, toolCallId: event.toolCallId });
          continue;
        }
        if (event.type === "tool.done") {
          this.logger.debug("runtime.tool.done", { turnId: event.turnId, toolName: event.toolName, toolCallId: event.toolCallId });
          continue;
        }
        if (event.type === "tool.failed") {
          this.logger.warn("runtime.tool.failed", { turnId: event.turnId, toolName: event.toolName, toolCallId: event.toolCallId, error: event.error.message });
          continue;
        }
        if (event.type === "message.appended" && "turnId" in event && event.message.role === "assistant") {
          const content = renderAssistantText(event.message.content);
          if (content !== undefined) {
            this.logger.debug("runtime.output.text", { turnId, messageId: event.message.id, text: content.slice(0, 2000) });
          }
          continue;
        }
        if (event.type === "turn.failed") {
          terminal = "failed";
          tracker.active = false;
          failure = { turnId: event.turnId, text: turnFailureText(event.error) };
          if (event.error.modelFailure) this.recordModelFailure(event.turnId, event.error.message);
          this.logger.warn("runtime.turn.failed", {
            turnId: event.turnId,
            error: event.error.message,
            ...(event.error.cause ? { chain: event.error.cause } : {}),
          });
          break;
        }
        if (event.type === "turn.aborted") {
          terminal = "aborted";
          tracker.active = false;
          this.logger.warn("runtime.turn.aborted", { turnId: event.turnId, reason: event.reason });
          break;
        }
      }
      if (terminal !== "failed" && terminal !== "aborted") {
        terminal = "done";
        if (passive) await this.options.will.observe?.({ turnId, status: "done", messages: [] });
      }
    } catch (cause) {
      consumeFailed = true;
      this.logger.warn("runtime.turn.consume_failed", { turnId, cause });
    } finally {
      for (const id of started) {
        this.announcer.announce(id, false, undefined, id === failure?.turnId && this.ledger.unanswered(tracker) ? failure.text : undefined);
        this.announcer.clearQuiet(id);
      }
      tracker.active = false;
      if (tracker.reservationId) {
        const outcome: WillReservationOutcome =
          tracker.delivered && tracker.turnId && tracker.deliveredMessageId
            ? { kind: "commit", turnId: tracker.turnId, messageId: tracker.deliveredMessageId }
            : {
                kind: "release",
                ...(tracker.turnId ? { turnId: tracker.turnId } : {}),
                reason: consumeFailed ? "consume-failed" : terminal === "failed" ? "failed" : terminal === "aborted" ? "aborted" : "done-without-delivery",
              };
        await this.ledger.settleAtTerminal(tracker, outcome).catch((cause) => {
          this.logger.warn("runtime.will_reservation_settlement_failed", { reservationId: tracker.reservationId, outcome, cause });
        });
      }
      this.ledger.release(tracker);
      const timing = this.stopped ? undefined : tracker.stopwatch?.finish(turnId, this.clock.now());
      if (timing) {
        this.logger.info("runtime.turn.timing", { ...timing, model: this.modelName, status: consumeFailed ? "failed" : terminal });
        this.events.emit("yesimbot/turn-timing", timing);
      }
      // A turn the process stop cut off stays unsettled: the next runtime of this conversation takes its inputs up again.
      if (turnId && !this.stopped) await this.journal({ type: "turn.settled", turnId });
      this.scheduleArchiveCheck();
    }
    return { status: consumeFailed ? "failed" : (terminal ?? "done"), delivered: tracker.delivered, sendAttempted: tracker.sendAttempted ?? false };
  }

  private reviewBeforeRegion(input: Pick<Parameters<typeof reviewBeforeRegion>[0], "request" | "sourceEntryIds" | "signal">): Promise<void> {
    return reviewBeforeRegion({
      ...input,
      plugins: this.options.plugins,
      conversation: this.options.channel.conversation,
      logger: this.logger,
      stopped: () => this.stopped,
    });
  }

  private state(): WillState {
    return { activeTurnId: this.agent.getActiveTurnId() };
  }

  private schedule<T>(task: () => Promise<T>): Promise<T> {
    return serialize(this.queueKey, task);
  }

  private assertOpen(): void {
    if (this.stopped) throw new AppError(RUNTIME_ERRORS.runtime_stopped, { effect: "none" });
  }

  private scheduleArchiveCheck(): void {
    if (this.webOutput || this.stopped || (this.options.archiveMaxBytes ?? 0) <= 0) return;
    void this.schedule(async () => {
      if (this.stopped || this.agent.getActiveTurnId() !== null) return;
      await this.archiveIfOversize();
    }).catch((error: unknown) => this.logger.warn("runtime.archive_check_failed", { reason: "archive_failed", ...errorFields(error) }));
  }

  private async archiveIfOversize(): Promise<void> {
    const maxBytes = this.options.archiveMaxBytes ?? 0;
    // Web chat keeps its session until the user explicitly starts a new conversation.
    if (this.webOutput || this.stopped || maxBytes <= 0 || this.contextWorkspace.status().backgroundActive) return;
    const conversation = this.options.channel.conversation;
    const from = `${conversation.currentSessionId()}.jsonl`;
    if (await conversation.archiveIfOversize(maxBytes))
      await this.options.tasks?.followRotation(channelStorageDirectory(this.context), from, `${conversation.currentSessionId()}.jsonl`);
  }
}

function renderAssistantText(content: AssistantContent): string | undefined {
  if (typeof content === "string") return content.trim() ? content : undefined;
  if (!Array.isArray(content)) return undefined;
  const text = content.map((part) => (typeof part === "string" ? part : part.type === "text" ? part.text : "")).join("");
  return text.trim() ? text : undefined;
}

/** A model failure keeps its public sentence, without the diagnostic tag and what the service said after it; anything else stays internal. */
function turnFailureText(error: AgentDiagnostic): string {
  return error.modelFailure ? error.message.replace(/\s*\[[^\]]*\][\s\S]*$/, "") : "处理这条消息时出错了。";
}
