import type { AgentPlugin, EphemeralImageProjectionStore, NativeImageInputPolicy } from "@yesimbot/agent-runtime";
import type { ReplyTriggerConfig } from "@yesimbot/contracts/reply-triggers";
import { AppError, errorFields, logger, type Logger } from "@yesimbot/foundation";

import type { ChatAccount } from "../accounts.js";
import { channelDirectoryName, type ChannelContext } from "../channels/index.js";
import { mergeSkills, type Skill, type SkillfulPlugin } from "../skills/index.js";
import type { TaskSource } from "../tasks/source.js";
import { protectPluginTools } from "../tool-policy.js";
import type { Awaitable } from "../types.js";
import { AGENT_ERRORS } from "./errors.js";
import type { ImagePreviewCapability } from "./image-preview.js";
import { CONVERSATION_PROFILE, type CapabilityProfile } from "./profile.js";
import type { ReplyStickerProvider } from "./reply.js";
import { fixedReplyEngine, defaultWillEngine, type WillEngine, type WillPlugin } from "./will.js";

type Disposer = () => void;

/** Stable character material for the main Agent, which authors the final reply. */
export interface MainAgentRoleProfile {
  /** What the character calls itself. */
  readonly name?: string;
  readonly characterDefinition?: string;
  readonly roleInstructions?: string;
  /** Card-authored note placed after the conversation history, as CCv3 intends. */
  readonly postHistoryInstructions?: string;
}

export interface MainAgentRoleProvider {
  resolve(context: ChannelContext): Awaitable<MainAgentRoleProfile | undefined>;
}

export interface ChannelPluginSetupContext {
  /** What this run may do; plugins read it instead of judging the role themselves. */
  readonly profile: CapabilityProfile;
  /** Validated host-captured task origin; never read from model instructions. */
  readonly taskSource?: TaskSource;
  /** A 子 bot's own computer: a device ID, or `null` when it uses none. Absent: the computer its bot uses now. */
  readonly computer?: string | null;
  /** The 普通 bot doing this task, whose own computer switch applies. Absent: the main bot. */
  readonly bot?: string;
  /**
   * The bot, 子 bot or 普通 bot, doing this background task, with the tools it was given (`toolSelected`; none: every
   * tool): what is given to a bot follows it into every conversation.
   */
  readonly agent?: { readonly name: string; readonly tools: readonly string[] };
  /** The console's group a background task works in, and the member doing it; absent outside a group. */
  readonly group?: { readonly id: string; readonly agent: string };
  readonly imageProjection: EphemeralImageProjectionStore;
  /** The selected execution model's native image route; absent never authorizes image projection. */
  readonly nativeImageInput?: NativeImageInputPolicy;
  /**
   * Core-owned read-before-send seam: reuse of the active image capability without duplicating
   * provider credentials or the ephemeral byte-retention policy. Absent means the channel has no
   * working image route, so a plugin must not claim it displayed any content.
   */
  readonly imagePreview?: ImagePreviewCapability;
  /** Core assembles this opted-in provider's role material in its frozen role section. */
  readonly rolePromptsManaged?: boolean;
  /**
   * Optional modern reply-delivery seam. A plugin registers one typed sticker provider (catalog,
   * exact prior-step evidence, private lease and real transport IDs) and receives a disposer. Core
   * never imports plugin storage or types; absence keeps standalone plugin behavior intact.
   */
  readonly replyDelivery?: ReplyDeliverySetupContext;
  /**
   * Changes when Magic Context commits a summary or the conversation starts a new session. The start of the request
   * changes then anyway, so content a plugin places there can be refreshed without costing the provider cache more.
   */
  readonly contextVersion?: () => Promise<string>;
}

export interface ReplyDeliverySetupContext {
  readonly version: 1;
  readonly ownership: "authored";
  readonly registerSticker: (provider: ReplyStickerProvider) => Disposer;
}

/** Tools a bot can be given as one, by `<name>-*`: an MCP server's. */
export interface ToolGroup {
  readonly name: string;
  readonly tools: readonly string[];
  /** Configured but not connected now: its tools are unknown, not gone. */
  readonly offline?: true;
}

export interface ChannelPlugin {
  /** Stable plugin name, independent of runtime instance and tool names. */
  readonly id?: string;
  /** Its tools a bot can be given as groups. */
  toolGroups?(): readonly ToolGroup[];
  readonly roleProfile?: MainAgentRoleProvider;
  setup(context: ChannelContext, bot: ChatAccount, runtime?: ChannelPluginSetupContext): Awaitable<SkillfulPlugin | null>;
}

/** What one conversation's agent is made of: its plugins and the skills it may read. */
export interface ChannelSetup {
  readonly plugins: SkillfulPlugin[];
  readonly skills: Skill[];
}

export class Agents {
  private readonly logger: Logger = logger("yesimbot.agents");

  private readonly plugins = new Set<ChannelPlugin>();
  private readonly willPlugins = new Set<WillPlugin>();
  private revisionValue = 0;

  /** Log levels follow the one logging configuration (convention 07). `diskSkills` are the operator's, in every conversation. `config` is read as it is used: Core swaps its config without a new Agents. */
  public constructor(
    private readonly config: { readonly replyTriggers?: ReplyTriggerConfig; readonly isOwner?: (context: ChannelContext) => boolean } = {},
    private readonly diskSkills: () => readonly Skill[] = () => [],
  ) {}

  public get revision(): number {
    return this.revisionValue;
  }

  public use(plugin: ChannelPlugin): Disposer {
    if (!this.plugins.has(plugin)) {
      this.plugins.add(plugin);
      this.revisionValue += 1;
    }
    return () => {
      if (this.plugins.delete(plugin)) this.revisionValue += 1;
    };
  }

  /** The operator's skills on disk changed: conversations take them once their runtime is replaced. */
  public skillsChanged(): void {
    this.revisionValue += 1;
  }

  /** The tool groups the plugins offer bots, by name. */
  public toolGroups(): ToolGroup[] {
    return [...this.plugins].flatMap((plugin) => plugin.toolGroups?.() ?? []).sort((a, b) => a.name.localeCompare(b.name));
  }

  public will(plugin: WillPlugin): Disposer {
    if (!this.willPlugins.has(plugin)) {
      this.willPlugins.add(plugin);
      this.revisionValue += 1;
    }
    return () => {
      if (this.willPlugins.delete(plugin)) this.revisionValue += 1;
    };
  }

  /** Resolved before plugin setup. Never blend identities. */
  public async resolveRoleProfile(context: ChannelContext): Promise<MainAgentRoleProfile | undefined> {
    let selected: MainAgentRoleProfile | undefined;
    // Registration changes belong to the next snapshot, not the middle of an async resolution.
    for (const plugin of [...this.plugins]) {
      const profile = await plugin.roleProfile?.resolve(context);
      if (!profile?.characterDefinition?.trim() && !profile?.roleInstructions?.trim() && !profile?.postHistoryInstructions?.trim()) continue;
      if (selected) throw new AppError(AGENT_ERRORS.agent_role_conflict, { effect: "none" });
      selected = profile;
    }
    return selected;
  }

  public async setup(context: ChannelContext, bot: ChatAccount, runtime?: ChannelPluginSetupContext): Promise<ChannelSetup> {
    const initialized: SkillfulPlugin[] = [];
    const profile = runtime?.profile ?? CONVERSATION_PROFILE;
    const here = conversationKey(context);
    // A skill limited to some conversations is offered only there, to the conversation and to the work it hands over.
    const skills: Skill[] = this.diskSkills().filter(
      (skill) => !("conversations" in skill) || !skill.conversations?.length || (here !== undefined && skill.conversations.includes(here)),
    );
    try {
      for (const plugin of [...this.plugins]) {
        if (!profile.speaks && plugin.roleProfile) continue;
        const setup = await plugin.setup(
          context,
          bot,
          runtime ? { ...runtime, rolePromptsManaged: runtime.rolePromptsManaged === true && plugin.roleProfile !== undefined } : undefined,
        );
        if (!setup) continue;
        skills.push(...(setup.skills ?? []));
        const kind = context.type === "direct" ? "direct" : "group";
        initialized.push(
          protectPluginTools(
            setup,
            { platform: context.platform, kind, owner: this.config.isOwner?.(context) === true },
            plugin.id ?? setup.name,
            (tools) =>
              // A background task's prompt drops other tasks' tools by design; for the main agent this is a prompt to fix.
              !profile.speaks
                ? undefined
                : this.logger.info("agents.prompt_pruned", { plugin: plugin.id ?? setup.name, platform: context.platform, kind, tools }),
            profile.role,
          ),
        );
      }
      return { plugins: initialized, skills: mergeSkills(skills) };
    } catch (cause) {
      for (const plugin of initialized.reverse()) {
        try {
          await plugin.stop?.();
        } catch (error) {
          this.logger.warn("agents.plugin_stop_failed", { plugin: plugin.name, ...errorFields(error) });
        }
      }
      throw cause;
    }
  }

  public async setupWill(context: ChannelContext): Promise<WillEngine> {
    const rules = this.config.replyTriggers;
    const fixed = rules?.platforms.includes(context.platform) ? fixedReplyEngine(rules) : undefined;
    const plugins = [...this.willPlugins].map((plugin, index) => ({ plugin, index }));
    plugins.sort((left, right) => left.plugin.priority - right.plugin.priority || left.index - right.index);
    this.logger.debug("agents.setup_will", {
      pluginCount: plugins.length,
      platform: context.platform,
      channelId: context.channelId,
    });
    for (const { plugin } of plugins) {
      if (plugin.match(context)) {
        const engine = await plugin.setup(context);
        this.logger.debug("agents.will_selected", { engine: engine.constructor?.name ?? "plugin", plugin: plugin.constructor?.name ?? "will-plugin" });
        // An extension's gate must admit the input before fixed rules apply.
        if (fixed)
          return {
            decide: async (input, state) => ((await engine.decide(input, state)) === "trigger" ? fixed.decide(input, state) : "wait"),
            debug: fixed.debug,
          };
        return engine;
      }
    }
    this.logger.debug("agents.will_selected", { engine: "default" });
    return fixed ?? defaultWillEngine;
  }
}

export type { WillBatchDecision, WillDebug, WillEngine, WillPlugin, WillReservationOutcome, WillState } from "./will.js";

export {
  createImagePreviewCapability,
  type ImageDescribeRequest,
  type ImagePreviewCapability,
  type ImagePreviewFrame,
  type ImagePreviewRequest,
} from "./image-preview.js";

export {
  extractProtectedTokens,
  fingerprintReplyPhaseInput,
  normalizeReplyParts,
  preflightReplyPhase,
  projectDeliveredText,
  REPLY_MAX_PHASE_BYTES,
  REPLY_MAX_UNITS,
  ReplyCoordinator,
  validateReplyParts,
  type PreparedReplyUnit,
  type ReplyDeliveryNotice,
  type ReplyJournalWriter,
  type ReplyMode,
  type ReplyPart,
  type ReplyProofWriter,
  type ReplySendFailureNotice,
  type ReplyStickerFrame,
  type ReplyStickerLease,
  type ReplyStickerProvider,
  type ReplyStickerStatus,
  type ReplyStickerTransport,
  type ReplyStickerView,
} from "./reply.js";

export { createReplyTools, type ReplyToolSet, type ReplyToolsOptions } from "./reply-tools.js";

/** The conversation's key as the conversation pickers keep it; a scope without one matches no limited skill. */
function conversationKey(context: ChannelContext): string | undefined {
  try {
    return channelDirectoryName(context);
  } catch {
    return undefined;
  }
}
