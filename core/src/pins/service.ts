import { channelStorageDirectory } from "@yesimbot/contracts";
import type { Clock } from "@yesimbot/foundation";

import type { ChatAccount } from "../accounts.js";
import type { ChannelPlugin, ChannelPluginSetupContext } from "../agents/index.js";
import { CONVERSATION_PROFILE } from "../agents/profile.js";
import type { ChannelContext } from "../channels/index.js";
import type { CoreService } from "../core.js";
import type { SkillfulPlugin } from "../skills/index.js";
import { protectPluginTools, toolAllowed } from "../tool-policy.js";
import { pinnedPart } from "./render.js";
import { PinStore } from "./store.js";
import { createPinTool } from "./tools.js";

/** Core's `pins` settings. */
export interface PinSettings {
  /** What the list may take of each request, in characters; what does not fit is counted and read with the tool. */
  readonly residentMaxChars: number;
  /** How many items one conversation's bot may keep. */
  readonly maxItems: number;
}

/** Each conversation's pinned list: the `pin` tool, and the list itself in every request of the conversation's bot. */
export class PinService implements ChannelPlugin {
  public readonly id = "core";

  private readonly store: PinStore;
  private disposeAgentPlugin?: () => void;

  public constructor(
    private readonly deps: { readonly host: Pick<CoreService, "agent" | "identity">; readonly clock: Clock },
    private config: PinSettings,
  ) {
    this.store = new PinStore(deps.clock);
  }

  public start(): void {
    this.disposeAgentPlugin = this.deps.host.agent.use(this);
  }

  public reconfigure(config: PinSettings): void {
    this.config = config;
  }

  public stop(): void {
    this.disposeAgentPlugin?.();
    this.disposeAgentPlugin = undefined;
  }

  public async setup(scope: ChannelContext, bot: ChatAccount, runtime?: ChannelPluginSetupContext): Promise<SkillfulPlugin | null> {
    const profile = runtime?.profile ?? CONVERSATION_PROFILE;
    // The list is the conversation's: a console group has none.
    if (profile.pins !== "write" || runtime?.group) return null;
    const { store } = this;
    const { host, clock } = this.deps;
    const context = { ...scope, selfId: scope.selfId ?? bot.selfId };
    const conversation = await host.identity.conversation(context);
    if (!toolAllowed(conversation, { name: "pin", pluginId: this.id, contexts: ["direct", "group"] })) return null;
    const channel = channelStorageDirectory(context);
    return protectPluginTools(
      {
        name: "pins",
        tools: () => [createPinTool(store, channel, clock, this.config.maxItems)],
        // A heartbeat in the background reads the list in its instruction instead.
        ...(profile.speaks ? { context: [{ slot: "pinned", text: () => pinnedPart(store.list(channel), this.config.residentMaxChars, clock) }] } : {}),
      } satisfies SkillfulPlugin,
      conversation,
      this.id,
      undefined,
      profile.role,
    );
  }
}
