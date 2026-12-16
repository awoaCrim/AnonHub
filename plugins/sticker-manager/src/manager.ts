import { EphemeralImageProjectionStore } from "@yesimbot/agent-runtime";
import { errorFields, logger, type Logger } from "@yesimbot/foundation";
import { protectPluginTools, toolAllowed } from "koishi-plugin-yesimbot/kernel";
import type { ChannelPluginSetupContext, ChannelResources, ChannelContext, ChatAccount, RuntimeIdentity, SkillfulPlugin } from "koishi-plugin-yesimbot/kernel";

import type { StickerConfig } from "./config.js";
import { StickerDeliveryService } from "./delivery.js";
import { StickerPreviewGate, StickerSendSlot } from "./preview-evidence.js";
import { createStickerPreviewTool } from "./preview-tool.js";
import { BotStickerSender } from "./sender.js";
import { projectStickerElements, projectStickerHistoryElements } from "./sticker-element.js";
import type { StickerStore } from "./store.js";
import { createStickerTools, stickerSendMessageBlockReason } from "./tools.js";
import { scopeKeyFor, type CategorySummary } from "./types.js";

const STICKER_PROMPT = "想发表情包时先用 sticker_search 按意思找：一句话写想表达的情绪或场合，别凭印象选。";

/**
 * What the library holds, for the runtime's prompt. Without it the bot did not know there was anything to send: sends
 * stopped the week the per-turn overview was dropped (2026-10-15) and stayed at none.
 */
function stickerCatalog(categories: CategorySummary[]): string {
  const total = categories.reduce((sum, item) => sum + item.count, 0);
  if (!total) return "";
  const listed = [...categories]
    .sort((left, right) => right.count - left.count)
    .slice(0, 30)
    .map((item) => `「${item.category}」${item.count}`)
    .join("、");
  return `库里有 ${total} 张，分类：${listed}。`;
}

/** Collecting and tidying the library is occasional: sticker_steal and sticker_manage come with this skill. */
const STICKER_LIBRARY_SKILL = {
  name: "sticker-library",
  description: "收藏和整理表情包：把聊天里看过的图片收藏成表情包，给表情包写描述、改分类、停用、删除。",
  instructions: `# 收藏和整理表情包

- sticker_steal 收藏聊天里一张你已经用 read 看过的图片，要写分类和一句描述。
- sticker_manage 整理当前可见的库：describe 写一句描述（画面、情绪、适合的场合），move 改分类，disable / enable 停用或启用，delete 删除（进回收站，管理员可在控制台恢复），rename_category、merge_category 整类改名或合并。
- 按需要做，不必每次对话都整理。
- 改完用 sticker_search 重新查询当前状态；disabled=true 只列已停用的。`,
};

type ConversationIdentity = Awaited<ReturnType<RuntimeIdentity["conversation"]>>;

/** What the plugin needs from the host: the channel resources and who is talking. */
export interface StickerHost {
  resources(scope: ChannelContext): Promise<ChannelResources>;
  conversation(scope: ChannelContext): Promise<ConversationIdentity>;
}

/** Which optional tools are eligible in this conversation; the prompt and skills only mention those. */
interface StickerPromptGrants {
  steal: boolean;
  manage: boolean;
}

export class StickerManager {
  public readonly id = "yesimbot-sticker-manager";

  private started = false;
  private capabilityRevisionValue = 0;
  private readonly logger: Logger = logger("yesimbot.sticker-manager");

  public constructor(
    public readonly config: StickerConfig,
    public readonly store: StickerStore,
    private readonly host: StickerHost,
  ) {}

  /** Opens the file store; the host registers this plugin with Core afterwards. */
  public async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      await this.store.ensure();
      this.logger.info("sticker_manager.started");
    } catch (cause) {
      this.started = false;
      throw cause;
    }
  }

  public async setup(scope: ChannelContext, bot: ChatAccount, runtime?: ChannelPluginSetupContext): Promise<SkillfulPlugin | null> {
    // Where the reply cannot carry a sticker (the web chat, a background task), finding one is of no use.
    if (!this.started || runtime?.replyDelivery?.version !== 1 || !runtime.replyDelivery.registerSticker) return null;
    const resources = await this.host.resources(scope);
    const conversation = await this.host.conversation({ ...scope, selfId: scope.selfId ?? bot.selfId });
    const granted = (name: string) => toolAllowed(conversation, { name, pluginId: this.id, contexts: ["direct", "group"] });
    return protectPluginTools(
      this.createAgentPlugin(scope, bot, resources, runtime, { steal: granted("sticker_steal"), manage: granted("sticker_manage") }),
      conversation,
      this.id,
    );
  }

  /** Registers one typed modern capability for this channel; the disposer is idempotent. */
  public registerDelivery(
    scope: ChannelContext,
    bot: ChatAccount,
    runtime: ChannelPluginSetupContext,
    delivery: StickerDeliveryService,
  ): (() => void) | undefined {
    const register = runtime.replyDelivery?.registerSticker;
    if (!register || runtime.replyDelivery?.version !== 1) return undefined;
    let disposed = false;
    let generation = 0;
    const getRevision = () => this.capabilityRevision;
    const revision = getRevision();
    const current = () => !disposed && getRevision() === revision;
    const allowed = async (name: string) => {
      const conversation = await this.host.conversation({ ...scope, selfId: scope.selfId ?? bot.selfId });
      return toolAllowed(conversation, { name, pluginId: this.id, contexts: ["direct", "group"] });
    };
    const dispose = register({
      get revision() {
        return getRevision() + generation;
      },
      status: (turnId) => (current() ? delivery.status(turnId) : "unavailable"),
      view: async (turnId, messages) => (current() && (await allowed("sticker_send")) ? delivery.view(turnId, messages) : undefined),
      isViewCurrent: (view, turnId) => current() && delivery.isViewCurrent(view, turnId),
      preflight: async (input) =>
        current() && (await allowed("sticker_send"))
          ? delivery.preflight({ ...input, stillAllowed: () => current() && (input.stillAllowed?.() ?? true) })
          : Promise.resolve({ error: "sticker_capability_retired" }),
    });
    return () => {
      if (disposed) return;
      disposed = true;
      generation++;
      dispose();
    };
  }

  private createAgentPlugin(
    scope: ChannelContext,
    bot: ChatAccount,
    resources: ChannelResources,
    runtime: ChannelPluginSetupContext | undefined,
    granted: StickerPromptGrants = { steal: false, manage: false },
  ): SkillfulPlugin {
    const artifactIds = new Map<string, string>();
    const sendSlot = new StickerSendSlot();
    const previewGate = new StickerPreviewGate();
    const scopeKey = scopeKeyFor(scope, this.config);
    const sender = new BotStickerSender(bot, scope);
    const revision = this.capabilityRevision;
    let retired = false;
    let activeTurn: { id: string } | undefined;
    let closedTurn: string | undefined;
    const captureTurn = (turnId: string) => {
      const captured = activeTurn;
      return () => !retired && this.capabilityRevision === revision && !!captured && captured.id === turnId && activeTurn === captured;
    };
    const delivery = new StickerDeliveryService({
      store: this.store,
      sender,
      scope,
      config: this.config,
      sendSlot,
      previewGate,
      captureTurn,
      onUsageWarning: (stickerId, cause) => this.logger.warn("sticker_manager.usage_update_failed", { stickerId, ...errorFields(cause) }),
    });
    const disposeDelivery = this.registerDelivery(scope, bot, runtime ?? { imageProjection: new EphemeralImageProjectionStore() }, delivery);
    return {
      name: "sticker-manager",
      tools: () => [
        createStickerPreviewTool({
          store: this.store,
          scopeKey,
          // The Core-owned store keeps preview bytes visible for the bounded live turn and out of
          // durable history; without it a preview has nothing to project.
          projection: runtime?.imageProjection ?? new EphemeralImageProjectionStore(),
          previewCapability: runtime?.imagePreview,
          gate: previewGate,
          captureTurn,
        }),
        ...createStickerTools({
          store: this.store,
          assets: resources.assets,
          scope,
          config: this.config,
          captureTurn,
        }),
      ],
      beforeToolCall: (call) => {
        // A legacy sticker artifact URI or a bare <sticker/> element in send_message would deliver
        // unread bytes through the text-resource path, bypassing exact-record admission and the quota.
        if (call.toolName !== "send_message") return;
        const reason = stickerSendMessageBlockReason(call.args);
        return reason ? { type: "block", reason } : undefined;
      },
      onTurnFinish: (_result, context) => {
        if (activeTurn?.id === context.turnId) {
          activeTurn = undefined;
          closedTurn = context.turnId;
        }
        delivery.finishTurn(context.turnId);
      },
      stop: () => {
        retired = true;
        activeTurn = undefined;
        disposeDelivery?.();
        delivery.stop();
      },
      prepareStep: (messages, context) => {
        if (retired || this.capabilityRevision !== revision || closedTurn === context.turnId) return messages;
        if (activeTurn?.id !== context.turnId) {
          if (activeTurn) delivery.finishTurn(activeTurn.id);
          activeTurn = { id: context.turnId };
        }
        return messages;
      },
      onAppend: (entries) =>
        projectStickerElements(entries, {
          store: this.store,
          artifacts: resources.artifacts,
          scopeKey,
          artifactIds,
        }),
      transformEntries: (entries) =>
        projectStickerHistoryElements(entries, {
          store: this.store,
          artifacts: resources.artifacts,
          scopeKey,
          artifactIds,
        }),
      appendSystemPrompt: async () => STICKER_PROMPT + stickerCatalog(await this.store.listCategories(scopeKey)),
      skills:
        granted.steal || granted.manage
          ? [{ ...STICKER_LIBRARY_SKILL, tools: [...(granted.steal ? ["sticker_steal"] : []), ...(granted.manage ? ["sticker_manage"] : [])] }]
          : [],
    } satisfies SkillfulPlugin;
  }

  private get capabilityRevision(): number {
    return this.capabilityRevisionValue;
  }

  public async stop(): Promise<void> {
    this.started = false;
    this.capabilityRevisionValue += 1;
    this.logger.info("sticker_manager.stopped");
  }
}
