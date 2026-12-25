import { EphemeralImageProjectionStore, EphemeralVideoProjectionStore, type NativeImageInputPolicy } from "@yesimbot/agent-runtime";
import { isOwnerChat } from "@yesimbot/contracts/platforms";
import { AppError, errorFields, logger, serialize, type Logger } from "@yesimbot/foundation";

import { isWebChatAccount, type ChatAccount, type SameAccount } from "../accounts.js";
import { createImagePreviewCapability } from "../agents/image-preview.js";
import { Agents, type ReplyStickerProvider } from "../agents/index.js";
import { CONVERSATION_PROFILE } from "../agents/profile.js";
import type { ReadVideoPolicy } from "../agents/tools.js";
import type { Channel, Channels } from "../channels/index.js";
import { type ChannelContext, type ChannelKey, deriveChannelKey } from "../channels/index.js";
import type { Config } from "../config.js";
import { CONVERSATION_ERRORS, conversationError } from "../conversations/errors.js";
import type { CoreEventBus } from "../events.js";
import { MessageBatchRegistry } from "../message-batches/index.js";
import { MODEL_ERRORS, type ChatModelRef, ModelService } from "../models/index.js";
import type { ChannelOverrides } from "../overrides.js";
import type { Tasks } from "../tasks/manager.js";
import { ChannelRuntime } from "./channel.js";
import { RUNTIME_ERRORS } from "./errors.js";

export class Runtimes {
  private readonly logger: Logger;
  private readonly runtimes = new Map<string, ChannelRuntime>();
  private readonly agentRevisions = new Map<string, number>();
  private readonly messageRevisions = new Map<string, number>();
  private readonly modelRevisions = new Map<string, number | undefined>();
  /** The Core config each runtime was built with, by `reconfigure` revision. */
  private readonly configRevisions = new Map<string, number>();
  private configRevision = 0;
  /** Outdated runtimes left to finish their turns before they are replaced. */
  private readonly retiring = new Set<ChannelRuntime>();
  private stopped = false;
  private stopTask: Promise<void> | undefined;
  private readonly messageRevisionDisposer: () => void;
  private readonly modelRevisionDisposer: () => void;

  public constructor(
    private readonly events: CoreEventBus,
    private readonly channels: Channels,
    private readonly model: ModelService,
    private config: Config,
    private readonly agents: Agents,
    private readonly messageBatches: MessageBatchRegistry = new MessageBatchRegistry(),
    private readonly overrides?: Pick<ChannelOverrides, "get">,
    private readonly tasks?: Tasks,
    private readonly sameAccount: SameAccount = (left, right) => left === right,
  ) {
    this.logger = logger("yesimbot.runtimes");
    this.messageRevisionDisposer = this.messageBatches.onRevision((revision) => {
      void this.invalidateMessageRuntimes(revision);
    });
    this.modelRevisionDisposer = events.on("yesimbot/model-registry-changed", (revision) => {
      void this.invalidateModelRuntimes(revision);
    });
  }

  public async get(channel: Channel, bot: ChatAccount): Promise<ChannelRuntime> {
    const key = runtimeKey(channel.context);
    let value!: ChannelRuntime;
    let retry = false;
    await serialize(key, async () => {
      this.assertOpen();
      const current = this.runtimes.get(key);
      const agentRevision = this.agents.revision;
      const currentRevision = this.agentRevisions.get(key);
      const messageRevision = this.messageBatches.revision;
      const currentMessageRevision = this.messageRevisions.get(key);
      const modelRevision = this.model.revision;
      const currentModelRevision = this.modelRevisions.get(key);
      const configRevision = this.configRevision;
      const currentConfigRevision = this.configRevisions.get(key);
      const sameBot = current ? this.sameAccount(current.account, bot) && current.account.selfId === bot.selfId : false;
      if (
        current &&
        sameBot &&
        currentRevision === agentRevision &&
        currentMessageRevision === messageRevision &&
        currentModelRevision === modelRevision &&
        currentConfigRevision === configRevision
      ) {
        value = current;
        return;
      }
      // Settings changed while a turn runs: that turn (and what is queued behind it) finishes in the runtime it
      // started in and still delivers; the change takes effect once the runtime is idle. Another Bot cannot wait.
      if (current && sameBot && current.busy()) {
        this.replaceWhenIdle(key, current);
        value = current;
        return;
      }
      if (current) {
        const reasons = [
          ...(sameBot ? [] : ["bot"]),
          ...(currentRevision === agentRevision ? [] : ["agent_revision"]),
          ...(currentMessageRevision === messageRevision ? [] : ["message_revision"]),
          ...(currentModelRevision === modelRevision ? [] : ["model_revision"]),
          ...(currentConfigRevision === configRevision ? [] : ["config"]),
        ];
        this.logger.warn("runtimes.get.recreate", {
          key,
          reasons,
          oldSelfId: current.selfId,
          newSelfId: bot.selfId,
          oldAgentRevision: currentRevision,
          newAgentRevision: agentRevision,
          oldMessageRevision: currentMessageRevision,
          newMessageRevision: messageRevision,
          oldModelRevision: currentModelRevision,
          newModelRevision: modelRevision,
        });
        await current.stop();
      }
      const chatModelId = this.chatModelFor(channel.context);
      const chat = this.model.resolveChatModel(chatModelId, channel.context);
      const toolChoice = resolveToolChoice(chat);
      if (toolChoice === undefined) {
        this.logger.debug("runtimes.tool_choice_compatible", {
          fullId: chat.fullId,
          provider: chat.providerId,
          model: chat.modelId,
          toolCallCapability: chat.entry.toolCall,
          providerToolCount: Object.keys(chat.tools ?? {}).length,
        });
      }
      const summarizer = this.resolveHistorianModel(chat, channel.context);
      const summaryThinking = (entry: typeof chat.entry) =>
        entry.thinkingLevel === "off" || entry.thinkingLevel === "minimal" || entry.thinkingLevel === "low" ? entry.thinkingLevel : "low";
      const historianModel = this.model.resolveChatModel(summarizer.fullId, channel.context, { thinkingLevel: summaryThinking(summarizer.entry) }).model;
      // A configured auxiliary model whose route fails (gone, refused, invalid output) hands the summary to the chat model.
      const historianFallbackModel =
        summarizer.fullId === chat.fullId
          ? undefined
          : this.model.resolveChatModel(chat.fullId, channel.context, { thinkingLevel: summaryThinking(chat.entry) }).model;
      const vision = this.resolveVision(channel.context);
      const imageProjection = new EphemeralImageProjectionStore();
      const readImagePolicy = resolveReadImagePolicy(chat, vision, this.config.imageInput);
      const readVideoPolicy = resolveReadVideoPolicy(chat, this.config.videoInput === true);
      const videoProjection = readVideoPolicy.mode === "native" ? new EphemeralVideoProjectionStore() : undefined;
      const registriesCurrent = () =>
        !this.stopped &&
        this.agents.revision === agentRevision &&
        this.messageBatches.revision === messageRevision &&
        this.model.revision === modelRevision &&
        this.chatModelFor(channel.context) === chatModelId;
      // Records persist guild/channel contexts without the bot; plugins need it.
      const botContext: ChannelContext = channel.context.type === "direct" ? channel.context : { ...channel.context, selfId: bot.selfId };
      const roleProfile = await this.agents.resolveRoleProfile(botContext);
      if (!registriesCurrent()) {
        retry = true;
        return;
      }
      const will = await this.agents.setupWill(botContext);
      // The channel-local holder collects exactly one typed sticker provider before the runtime is
      // frozen. Capability generation changes invalidate prepared phases.
      let providerGeneration = 0;
      let frozen = false;
      let stickerProvider: ReplyStickerProvider | undefined;
      const { plugins, skills } = await this.agents
        .setup(botContext, bot, {
          profile: CONVERSATION_PROFILE,
          imageProjection,
          nativeImageInput: readImagePolicy,
          imagePreview: createImagePreviewCapability({ policy: readImagePolicy, projection: imageProjection }),
          rolePromptsManaged: true,
          // The web chat's reply sends no stickers: it offers no sticker delivery, so no sticker tools come with it.
          ...(isOwnerChat(botContext.platform, botContext.type) && isWebChatAccount(bot)
            ? {}
            : {
                replyDelivery: {
                  version: 1 as const,
                  ownership: "authored" as const,
                  registerSticker: (provider: ReplyStickerProvider) => {
                    if (frozen || stickerProvider) throw new AppError(RUNTIME_ERRORS.runtime_setup_conflict, { effect: "none", detail: "sticker delivery" });
                    stickerProvider = provider;
                    providerGeneration++;
                    return () => {
                      if (stickerProvider === provider) {
                        stickerProvider = undefined;
                        providerGeneration++;
                      }
                    };
                  },
                },
              }),
          contextVersion: async () =>
            JSON.stringify([channel.conversation.currentSessionId(), (await channel.conversation.contextRegions()).map((region) => region.id)]),
        })
        .catch((cause) => {
          frozen = true;
          stickerProvider = undefined;
          providerGeneration++;
          throw cause;
        });
      frozen = true;
      const boundSticker = stickerProvider;
      const selectedProviderGeneration = providerGeneration;
      const providerCurrent = () => providerGeneration === selectedProviderGeneration && stickerProvider === boundSticker;
      const stillCurrent = () => registriesCurrent() && providerCurrent();
      // Setup may await while any owning registry changes. Retire before init can write history.
      if (!stillCurrent()) {
        for (const plugin of plugins.reverse()) {
          try {
            await plugin.stop?.();
          } catch (error) {
            this.logger.warn("runtimes.plugin_stop_failed", { key, ...errorFields(error) });
          }
        }
        retry = true;
        return;
      }
      const runtime = new ChannelRuntime(this.events, {
        channel,
        bot,
        will,
        model: chat.model,
        contextModelLimit: chat.entry.limit,
        resolveContextModelLimit: (model) => this.model.contextLimit(model),
        resolveModelOutput: (model) => this.model.outputLimit(model),
        historyProjection: chat.capabilities?.historyProjection ?? "default",
        directImageInput: this.config.imageInput && resolvePrimaryImageInput(chat),
        toolChoice,
        historianModel,
        historianFallbackModel,
        providerTools: chat.tools,
        visionModel: vision?.model,
        readImagePolicy,
        readVideoPolicy,
        ...(videoProjection ? { videoProjection } : {}),
        imageProjection,
        config: this.config,
        tasks: this.tasks,
        plugins,
        skills,
        residentSkillTools: isOwnerChat(botContext.platform, botContext.type),
        roleProfile,
        // A registered runtime keeps delivering after a settings change until it is replaced (`replaceWhenIdle`).
        replyStillCurrent: () => !this.stopped && providerCurrent(),
        ...(stickerProvider ? { sticker: stickerProvider } : {}),
        messageBatch: this.messageBatches.select(channel.context),
        archiveMaxBytes: this.config.session.archive.maxKB * 1024,
      });
      try {
        await runtime.init();
      } catch (cause) {
        await runtime.stop().catch((error: unknown) => this.logger.warn("runtimes.runtime_stop_failed", { key, ...errorFields(error) }));
        throw cause;
      }
      // Already-persisted history is canonical; retrying never rolls it back.
      if (!stillCurrent()) {
        await runtime.stop();
        retry = true;
        return;
      }
      if (this.agents.revision !== agentRevision) {
        this.logger.warn("runtimes.get.agent_revision_changed", { key, selectedRevision: agentRevision, latestRevision: this.agents.revision });
        await runtime.stop();
        retry = true;
        return;
      }
      const latestMessageRevision = this.messageBatches.revision;
      if (latestMessageRevision !== messageRevision) {
        this.logger.warn("runtimes.get.message_revision_changed", { key, selectedRevision: messageRevision, latestRevision: latestMessageRevision });
        await runtime.stop();
        retry = true;
        return;
      }
      this.runtimes.set(key, runtime);
      this.agentRevisions.set(key, agentRevision);
      this.messageRevisions.set(key, messageRevision);
      this.modelRevisions.set(key, modelRevision);
      this.configRevisions.set(key, configRevision);
      this.logger.debug("runtimes.get.created", { key, selfId: bot.selfId, agentRevision, messageRevision, modelRevision, runtimeCount: this.runtimeCount() });
      value = runtime;
    });
    if (retry) return this.get(channel, bot);
    return value;
  }

  /** The conversation's own reply model while it is registered, otherwise the configured one; "" when neither is set (resolving it fails). */
  public chatModelFor(context: ChannelContext): string {
    const own = this.overrides?.get(context)?.chatModel;
    return own && this.model.listChatModels().some((model) => model.fullId === own) ? own : (this.config.chatModel ?? "");
  }

  /** Drops one conversation's live runtime (history stays); its next turn builds a new one. */
  public async release(ctx: ChannelContext): Promise<void> {
    const key = runtimeKey(ctx);
    await serialize(key, async () => {
      const current = this.runtimes.get(key);
      if (current) {
        this.logger.debug("runtimes.release", { key });
        await current.stop();
      }
      this.runtimes.delete(key);
      this.agentRevisions.delete(key);
      this.messageRevisions.delete(key);
      this.modelRevisions.delete(key);
    });
  }

  public async reset(ctx: ChannelContext): Promise<void> {
    const key = runtimeKey(ctx);
    await serialize(key, async () => {
      const current = this.runtimes.get(key);
      if (current) {
        this.logger.warn("runtimes.reset", { key });
        await current.stop();
      }
      this.runtimes.delete(key);
      this.agentRevisions.delete(key);
      this.messageRevisions.delete(key);
      this.modelRevisions.delete(key);
      await this.channels.reset(ctx);
    });
  }

  public stop(): Promise<void> {
    if (this.stopTask) return this.stopTask;
    this.stopped = true;
    this.logger.debug("runtimes.stop", { runtimeCount: this.runtimes.size });
    this.messageRevisionDisposer();
    this.modelRevisionDisposer();
    this.stopTask = Promise.allSettled([...this.runtimes.values()].map((runtime) => runtime.stop())).then(() => {
      this.runtimes.clear();
      this.agentRevisions.clear();
      this.messageRevisions.clear();
      this.modelRevisions.clear();
    });
    return this.stopTask;
  }

  /** Stop this conversation's running turn, if any (a user's stop button). Nothing starts a runtime here. */
  public async interrupt(ctx: ChannelContext): Promise<boolean> {
    return (await this.runtimes.get(runtimeKey(ctx))?.interruptActiveTurn()) ?? false;
  }

  public async archive(ctx: ChannelContext, noSummary = false, expectedSession?: string): Promise<string> {
    const key = runtimeKey(ctx);
    await serialize(key, async () => {
      const channel = await this.channels.resolve(ctx);
      const checkSession = () => {
        if (expectedSession !== undefined && `${channel.conversation.currentSessionId()}.jsonl` !== expectedSession)
          throw conversationError(CONVERSATION_ERRORS.conversation_changed);
      };
      checkSession();
      if (expectedSession !== undefined && !(await channel.conversation.storage.read()).length) throw conversationError(CONVERSATION_ERRORS.conversation_empty);
      const runtime = this.runtimes.get(key);
      if (runtime) {
        this.logger.warn("runtimes.archive", { key });
        await runtime.stop();
      }
      this.runtimes.delete(key);
      this.agentRevisions.delete(key);
      this.messageRevisions.delete(key);
      this.modelRevisions.delete(key);
      // Stopping an active turn may settle an automatic archive. Never rotate its replacement.
      checkSession();
      await channel.conversation.archive(noSummary);
    });
    return "已归档当前会话。";
  }

  public clear(ctx: ChannelContext): Promise<void> {
    return this.reset(ctx);
  }

  public async list(ctx: ChannelContext): Promise<string> {
    const sessions = await (await this.channels.resolve(ctx)).conversation.list();
    return sessions.length ? sessions.map((session) => `${session.isActive ? "→ " : "  "}${session.filename}`).join("\n") : "无会话记录。";
  }

  /**
   * History summaries use the auxiliary model (user, 2026-11-21: no separate setting). Unlike other auxiliary work they
   * stay on the chat model when none is usable, so a long conversation can still be summarized.
   */
  private resolveHistorianModel(fallback: ChatModelRef, context: ChannelContext): ChatModelRef {
    if (!this.config.auxiliaryModel?.trim()) return fallback;
    try {
      return this.model.resolveAuxiliaryModel("history-summary", context);
    } catch {
      return fallback;
    }
  }

  private resolveVision(context: ChannelContext) {
    const configured = this.config.visionModel?.trim();
    if (!configured) return undefined;
    try {
      const vision = this.model.resolveChatModel(configured, context);
      const imageCapable = vision.entry.modalities?.input?.includes("image") ?? false;
      this.logger.debug("runtimes.vision_model_resolved", {
        route: "vision",
        source: "config.visionModel",
        fullId: vision.fullId,
        provider: vision.providerId,
        model: vision.modelId,
        imageCapable,
      });
      if (imageCapable) return vision;
      this.logger.warn("runtimes.vision_model_not_image_capable", {
        route: "vision",
        source: "config.visionModel",
        fullId: vision.fullId,
      });
      return undefined;
    } catch (cause) {
      const code = cause instanceof AppError ? cause.code : MODEL_ERRORS.model_not_found;
      this.logger.warn("runtimes.vision_model_unavailable", {
        route: "vision",
        source: "config.visionModel",
        model: configured,
        code,
      });
      return undefined;
    }
  }

  private async invalidateMessageRuntimes(revision: number): Promise<void> {
    if (this.stopped) return;
    await Promise.all(
      [...this.runtimes.keys()].map((key) =>
        serialize(key, async () => {
          const currentRevision = this.messageRevisions.get(key);
          if (currentRevision === undefined || currentRevision >= revision) return;
          const runtime = this.runtimes.get(key);
          if (runtime?.busy()) return this.replaceWhenIdle(key, runtime);
          if (runtime) {
            this.logger.warn("runtimes.invalidate_message", { key, currentRevision, newRevision: revision });
            await runtime.stop();
          }
          this.runtimes.delete(key);
          this.agentRevisions.delete(key);
          this.messageRevisions.delete(key);
          this.modelRevisions.delete(key);
          this.configRevisions.delete(key);
        }),
      ),
    );
  }

  /** A new Core config: idle runtimes are rebuilt now, busy ones once their turns end, none is interrupted. */
  public async reconfigure(config: Config): Promise<void> {
    if (this.stopped) return;
    this.config = config;
    const revision = ++this.configRevision;
    await Promise.all(
      [...this.runtimes.keys()].map((key) =>
        serialize(key, async () => {
          if ((this.configRevisions.get(key) ?? revision) >= revision) return;
          const runtime = this.runtimes.get(key);
          if (runtime?.busy()) return this.replaceWhenIdle(key, runtime);
          await runtime?.stop();
          this.runtimes.delete(key);
          this.agentRevisions.delete(key);
          this.messageRevisions.delete(key);
          this.modelRevisions.delete(key);
          this.configRevisions.delete(key);
        }),
      ),
    );
  }

  private async invalidateModelRuntimes(revision: number): Promise<void> {
    if (this.stopped) return;
    await Promise.all(
      [...this.runtimes.keys()].map((key) =>
        serialize(key, async () => {
          const currentRevision = this.modelRevisions.get(key);
          if (currentRevision === undefined || currentRevision >= revision) return;
          const runtime = this.runtimes.get(key);
          if (runtime?.busy()) return this.replaceWhenIdle(key, runtime);
          if (runtime) {
            this.logger.warn("runtimes.invalidate_model", { key, currentRevision, newRevision: revision });
            await runtime.stop();
          }
          this.runtimes.delete(key);
          this.agentRevisions.delete(key);
          this.messageRevisions.delete(key);
          this.modelRevisions.delete(key);
          this.configRevisions.delete(key);
        }),
      ),
    );
  }

  private assertOpen(): void {
    if (this.stopped) throw new AppError(RUNTIME_ERRORS.runtime_stopped, { effect: "none" });
  }

  /** Whether the runtime registered under `key` was built before the current agent, message-batch or model registry. */
  private outdated(key: string): boolean {
    return (
      this.agentRevisions.get(key) !== this.agents.revision ||
      this.messageRevisions.get(key) !== this.messageBatches.revision ||
      this.modelRevisions.get(key) !== this.model.revision ||
      this.configRevisions.get(key) !== this.configRevision
    );
  }

  /** Retires an outdated runtime once its turns have ended; the next input builds its replacement. */
  private replaceWhenIdle(key: string, runtime: ChannelRuntime): void {
    if (this.retiring.has(runtime)) return;
    this.retiring.add(runtime);
    this.logger.info("runtimes.replace_after_turn", { key });
    void runtime
      .wait()
      .catch((error: unknown) => this.logger.warn("runtimes.wait_failed", { key, ...errorFields(error) }))
      .then(() =>
        serialize(key, async () => {
          this.retiring.delete(runtime);
          if (this.stopped || this.runtimes.get(key) !== runtime || !this.outdated(key)) return;
          // A turn started between going idle and this check: wait for that one too.
          if (runtime.busy()) return this.replaceWhenIdle(key, runtime);
          this.logger.warn("runtimes.replaced_after_turn", { key });
          await runtime.stop();
          this.runtimes.delete(key);
          this.agentRevisions.delete(key);
          this.messageRevisions.delete(key);
          this.modelRevisions.delete(key);
          this.configRevisions.delete(key);
        }),
      )
      .catch((cause: unknown) => this.logger.warn("runtimes.replace_after_turn_failed", { key, cause }));
  }

  private runtimeCount(): number {
    return [...this.runtimes.values()].length;
  }
}

/**
 * Capability gate for provider-side forced tool calling. Only a model whose resolved config
 * explicitly declares `toolCall: true` is forced, and only when no provider-defined tool is mixed
 * in: provider adapters may drop Core function declarations when both are present, and an unknown
 * capability must never be guessed from the provider name. When this returns `undefined` the turn
 * still requires a terminal tool - it just cannot rely on the provider to force one.
 */
export function resolveToolChoice(chat: Pick<ChatModelRef, "entry" | "tools">): "required" | undefined {
  if (chat.entry.toolCall !== true) return undefined;
  if (chat.tools && Object.keys(chat.tools).length > 0) return undefined;
  return "required";
}

export function resolvePrimaryImageInput(primary: ChatModelRef): boolean {
  const inputs = primary.entry.modalities?.input;
  if (inputs?.includes("image")) return true;
  // A video selection does not declare the model text/video-only.
  // Unknown image metadata can use the adapter's native route; explicit exclusions win.
  return (inputs === undefined || primary.inputModalitiesSource === "selection") && primary.capabilities.imageToolResult === "native";
}

/** Reading must deliver pixels to the execution model; a separate description is not a read. */
export function resolveReadImagePolicy(primary: ChatModelRef, _vision: ChatModelRef | undefined, imageInput: boolean): NativeImageInputPolicy {
  if (imageInput && resolvePrimaryImageInput(primary) && primary.capabilities.imageToolResult === "native") {
    return {
      mode: "native",
      ...(primary.capabilities.imageToolResultMediaTypes === undefined ? {} : { nativeMediaTypes: primary.capabilities.imageToolResultMediaTypes }),
    };
  }

  return { mode: "unavailable" };
}

// Model modalities and adapter transport are capabilities, not additional operator switches.
export function resolveReadVideoPolicy(primary: ChatModelRef, videoInput: boolean): Pick<ReadVideoPolicy, "mode"> {
  const native = videoInput && (primary.entry.modalities?.input?.includes("video") ?? false) && primary.capabilities.videoInput === "native";
  return { mode: native ? "native" : "unavailable" };
}

function runtimeKey(ctx: ChannelContext): ChannelKey {
  return deriveChannelKey(ctx);
}

export { ChannelRuntime } from "./channel.js";

export type { RuntimeResult, PostOptions } from "./types.js";
