import { join } from "node:path";

import {
  createRoleCard,
  deleteRoleCard,
  editRoleCard,
  listRoleCardIds,
  readRoleCard,
  readRoleCardPicture,
  ROLE_CARDS_DIR,
  writeRoleCardEdit,
  type StoredRoleCard,
} from "@yesimbot/character-cards";
import {
  blankRoleCardText,
  parseSoul,
  ROLE_CARD_PICTURES,
  ROLE_CARD_TEXT_KEYS,
  roleCardAbout,
  soulOf,
  type RoleCard,
  type RoleCardPictureKey,
} from "@yesimbot/contracts/role-cards";
import { AppError, errorFields, logger, newId } from "@yesimbot/foundation";

import type { ChatAccount } from "../accounts.js";
import type { MainAgentRoleProfile, MainAgentRoleProvider } from "../agents/index.js";
import type { ChannelContext } from "../channels/index.js";
import type { CoreService } from "../core.js";
import { RESOURCE_ERRORS, resourceError } from "../resources/index.js";
import type { SkillfulPlugin } from "../skills/index.js";
import type { CharacterBot, CharacterBots } from "../tasks/agents.js";
import { protectPluginTools } from "../tool-policy.js";
import { ROLE_CARD_ERRORS } from "./errors.js";
import { createUpdateRoleCardTool, UPDATE_ROLE_CARD, updateRoleCardFailure, type OwnCardUpdate, type UpdateRoleCardResult } from "./own-card.js";
import { assembleRoleProfile } from "./prompt.js";
import { ROLE_PICTURE_URIS, ROLE_PICTURES_SCHEME_PROMPT, rolePicturesPrompt } from "./visual-reference.js";

export const ROLEPLAY_PLUGIN_NAME = "core";

const ROLE_CARD_SKILL = {
  name: "role-card",
  description: "改你自己的角色卡：设定、示例对话、回复前提醒和两张图。主人要你改人设或形象时读它。",
  instructions: `# 改角色卡\n\n用 ${UPDATE_ROLE_CARD} 改，只在主人明确要你改时改。`,
  tools: [UPDATE_ROLE_CARD],
};

const log = logger("yesimbot.roleplay");

/** What roleplay needs from Core's service. */
export type RoleplayHost = Pick<CoreService, "agent" | "resource"> & { readonly tasks: Pick<CoreService["tasks"], "useCharacters"> };

interface LoadedCard {
  readonly stored: StoredRoleCard;
  /** The card as Core places it, pictures included; built once per load. */
  readonly profile: MainAgentRoleProfile;
}

/**
 * Role cards: the main Agent's role profile, `role://self/…` pictures and the bot's own card edits. Every card is a 普通
 * bot (user, 2026-12-02), which Core's tasks get from here; the configured one is the main bot.
 */
export class Roleplay {
  public readonly name = ROLEPLAY_PLUGIN_NAME;
  public readonly roleProfile: MainAgentRoleProvider = { resolve: () => this.resolve() };
  private loadGeneration = 0;
  /** The card the bot speaks with, everywhere. */
  private active?: LoadedCard;
  private disposeAgentPlugin: (() => void) | undefined;
  private disposeReader: (() => void) | undefined;
  private disposeCharacters: (() => void) | undefined;
  /** The bot's own card edits, one at a time. */
  private edits: Promise<unknown> = Promise.resolve();

  /** Cards live under `baseDir` (the state directory); `card` reads Core's `characterCard` as it is now. */
  public constructor(
    private readonly host: RoleplayHost,
    private readonly card: () => string | undefined,
    private readonly baseDir: string,
  ) {}

  public async start(): Promise<void> {
    const generation = ++this.loadGeneration;
    this.disposeAgentPlugin?.();
    this.disposeAgentPlugin = undefined;
    this.disposeReader?.();
    this.disposeReader = undefined;

    const active = this.card()?.trim();
    let loaded: LoadedCard | undefined;
    if (active) {
      try {
        const stored = await readRoleCard(this.baseDir, active);
        const profile = assembleRoleProfile(stored.card);
        const pictures = rolePicturesPrompt(stored.card.pictures);
        loaded = {
          stored,
          profile: pictures ? { ...profile, roleInstructions: [profile.roleInstructions, pictures].filter(Boolean).join("\n\n") } : profile,
        };
      } catch (cause) {
        log.warn("roleplay.card_skipped", { card: active, ...errorFields(cause) });
      }
    }
    if (generation !== this.loadGeneration) return;
    this.active = loaded;
    this.disposeCharacters?.();
    this.disposeCharacters = this.host.tasks.useCharacters(this.characters(loaded?.stored.id));
    if (!loaded) {
      log.warn("roleplay.no_character");
      return;
    }
    if (Object.keys(loaded.stored.card.pictures).length) {
      this.disposeReader = this.host.resource.use({
        scheme: "role",
        prompt: ROLE_PICTURES_SCHEME_PROMPT,
        setup: async (_resources, uri) => this.openPicture(uri),
      });
    }
    this.disposeAgentPlugin = this.host.agent.use(this);
  }

  /** Card resolution for the main Agent; Core places it once in its continuous role section. */
  public resolve(): MainAgentRoleProfile | undefined {
    return this.active?.profile;
  }

  public async setup(scope: ChannelContext, _bot: ChatAccount): Promise<SkillfulPlugin> {
    const resources = await this.host.resource.get(scope);
    // Reloading re-registers the role, and that retires every runtime built before it, the running turn's replies
    // included (Core's `replyStillCurrent`). So an edit
    // takes effect when the turn that made it ends (done, aborted or failed), not when another conversation's turn does.
    let edited = false;
    const update = async (change: OwnCardUpdate) => {
      const result = await this.updateOwnCard(change);
      if (result.ok) edited = true;
      return result;
    };
    const plugin: SkillfulPlugin = {
      name: "roleplay",
      tools: () => [createUpdateRoleCardTool({ resources, update })],
      // Editing the card is occasional: the tool waits in a skill, out of every other request.
      skills: [ROLE_CARD_SKILL],
      onTurnFinish: async () => {
        if (!edited) return;
        edited = false;
        await this.start();
      },
    };
    return protectPluginTools(plugin, { platform: scope.platform, kind: scope.type === "direct" ? "direct" : "group" }, ROLEPLAY_PLUGIN_NAME);
  }

  public async stop(): Promise<void> {
    this.loadGeneration += 1;
    this.disposeAgentPlugin?.();
    this.disposeAgentPlugin = undefined;
    this.disposeReader?.();
    this.disposeReader = undefined;
    this.disposeCharacters?.();
    this.disposeCharacters = undefined;
  }

  /** The cards as bots; read from disk each time, since the console and a bot's own edits write them too. */
  private characters(main: string | undefined): CharacterBots {
    const bot = (id: string, card: RoleCard): CharacterBot => ({ id, name: card.name.trim() || "未命名角色", about: roleCardAbout(card), soul: soulOf(card) });
    return {
      main,
      list: async () => {
        const cards = await Promise.all((await listRoleCardIds(this.baseDir)).map((id) => readRoleCard(this.baseDir, id).catch(() => undefined)));
        return cards.flatMap((stored) => (stored ? [bot(stored.id, stored.card)] : [])).sort((a, b) => a.name.localeCompare(b.name, "zh"));
      },
      create: async (name, soul) => {
        const id = newId();
        const card = { ...blankRoleCardText(), ...parseSoul(soul), name, pictures: {} };
        await createRoleCard(this.baseDir, id, card);
        return bot(id, card);
      },
      write: async (id, soul) => {
        const stored = await readRoleCard(this.baseDir, id);
        await writeRoleCardEdit(stored, editRoleCard(stored.card, parseSoul(soul)));
      },
      remove: async (id) => {
        if (id === main) throw new Error("main_character");
        await deleteRoleCard(this.baseDir, id);
      },
      picture: async (id, picture) => {
        const stored = await readRoleCard(this.baseDir, id);
        await writeRoleCardEdit(stored, editRoleCard(stored.card, {}, { reference: picture }));
      },
      saved: async (id) => {
        if (id === this.active?.stored.id) await this.start();
      },
      folder: (id) => join(this.baseDir, ROLE_CARDS_DIR, id),
    };
  }

  /** A picture of the bot's card, read when asked for. */
  private async openPicture(uri: URL) {
    const key = (Object.keys(ROLE_PICTURE_URIS) as RoleCardPictureKey[]).find((item) => ROLE_PICTURE_URIS[item] === uri.href);
    if (!key) throw resourceError(RESOURCE_ERRORS.resource_not_found);
    const card = this.active;
    let picture;
    try {
      picture = card && (await readRoleCardPicture(card.stored, key));
    } catch (cause) {
      log.warn("roleplay.picture_unreadable", { card: card?.stored.id, picture: key, ...errorFields(cause) });
    }
    if (!picture) throw resourceError(RESOURCE_ERRORS.resource_unavailable);
    const extension = picture.mediaType === "image/jpeg" ? "jpg" : picture.mediaType.slice("image/".length);
    return { ...picture, filename: `${key === "reference" ? "appearance" : key}.${extension}` };
  }

  /** The bot's edit of its card; the next message uses it. */
  private updateOwnCard(change: OwnCardUpdate): Promise<UpdateRoleCardResult> {
    const run = this.edits.then(async (): Promise<UpdateRoleCardResult> => {
      const loaded = this.active;
      let stored: StoredRoleCard;
      try {
        if (!loaded) throw new AppError(ROLE_CARD_ERRORS.role_card_unavailable, { effect: "none" });
        stored = await readRoleCard(this.baseDir, loaded.stored.id);
      } catch (cause) {
        log.warn("roleplay.own_card_unreadable", { card: loaded?.stored.id, ...errorFields(cause) });
        return updateRoleCardFailure(ROLE_CARD_ERRORS.role_card_unavailable, cause);
      }
      const edit = editRoleCard(stored.card, change.text, change.pictures);
      const changed = [
        ...ROLE_CARD_TEXT_KEYS.filter((key) => edit.card[key] !== stored.card[key]),
        ...ROLE_CARD_PICTURES.map(({ key }) => key).filter((key) => edit.card.pictures[key] !== stored.card.pictures[key]),
      ];
      if (!changed.length) return updateRoleCardFailure(ROLE_CARD_ERRORS.role_card_unchanged);
      try {
        // The console may have saved the card meanwhile; never overwrite that.
        await writeRoleCardEdit(stored, edit);
      } catch (cause) {
        if (cause instanceof AppError && cause.code === "file_changed") return updateRoleCardFailure(ROLE_CARD_ERRORS.role_card_changed, cause);
        log.warn("roleplay.own_card_write_failed", { card: stored.id, ...errorFields(cause) });
        return updateRoleCardFailure(ROLE_CARD_ERRORS.role_card_unavailable, cause);
      }
      log.info("roleplay.own_card_updated", { card: stored.id, changed });
      // The role reloads when this turn ends (`setup`); each conversation takes the new card with its next message.
      return { ok: true, changed, note: "从下一条消息起生效。" };
    });
    this.edits = run.catch(() => {});
    return run;
  }
}
