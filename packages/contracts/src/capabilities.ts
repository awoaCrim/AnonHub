import { z } from "zod/v4";

import { conversationKind, opaqueId, type ConversationIdentity, type ConversationKind } from "./identity.js";
import { PLATFORMS } from "./platforms.js";

export const toolExecutionKindSchema = z.enum(["communication", "read", "computer", "content", "service"]);

/**
 * The kinds of background task; the main conversation is not one of them. `task` is work handed to a bot, `schedule`
 * a silent schedule's run: whatever the main conversation could have done for it, except speaking.
 */
export const taskWorkerKindSchema = z.enum(["task", "schedule"]);

export type ToolExecutionKind = z.infer<typeof toolExecutionKindSchema>;

export type TaskWorkerKind = z.infer<typeof taskWorkerKindSchema>;

/** A tool declaration is code/extension metadata, never a per-conversation grant. */
export const toolCapabilitySchema = z
  .object({
    platforms: z
      .array(opaqueId.refine((value) => value !== "*"))
      .min(1)
      .max(64),
    executionKind: toolExecutionKindSchema,
    contexts: z.array(conversationKind).min(1).max(2).optional(),
    workers: z.array(taskWorkerKindSchema).max(2).optional(),
    owner: z.literal(true).optional(),
  })
  .strict();

export interface ToolCapability {
  readonly platforms: readonly string[];
  readonly executionKind: ToolExecutionKind;
  readonly contexts?: readonly ("direct" | "group")[];
  /** The background tasks that may use the tool; absent: every one (a computer tool only on a computer). */
  readonly workers?: readonly TaskWorkerKind[];
  /** Only in the owner's own conversations: it reaches the whole instance. */
  readonly owner?: true;
}

/** `owner`: this is one of the owner's own conversations (their web chat, or a private chat of an account registered as theirs). */
export type ToolCapabilityScope = Pick<ConversationIdentity, "platform" | "kind"> & { readonly owner?: boolean };

export interface ToolDescriptor {
  readonly name: string;
  readonly pluginId: string;
  readonly contexts: readonly ConversationKind[];
  readonly capability?: ToolCapability;
}

export type CapabilityDecision =
  | { allowed: true }
  | { allowed: false; reason: "invalid-identity" | "undeclared-tool" | "unsupported-platform" | "unsupported-context" | "owner-only" };

/** Whether a declared tool works here: on this platform, in this kind of chat and, for one of the instance's own, only with its owner. */
export function authorizeToolCapability(identity: { readonly conversation: ToolCapabilityScope }, capability: ToolCapability | undefined): CapabilityDecision {
  const scope = identity.conversation;
  if (!scope || !opaqueId.safeParse(scope.platform).success || !conversationKind.safeParse(scope.kind).success)
    return { allowed: false, reason: "invalid-identity" };
  const parsed = toolCapabilitySchema.safeParse(capability);
  if (!parsed.success) return { allowed: false, reason: "undeclared-tool" };
  const declared = parsed.data;
  if (!declared.platforms.includes(scope.platform)) return { allowed: false, reason: "unsupported-platform" };
  if (declared.contexts && !declared.contexts.includes(scope.kind)) return { allowed: false, reason: "unsupported-context" };
  if (declared.owner && scope.owner !== true) return { allowed: false, reason: "owner-only" };
  return { allowed: true };
}

/** A read-only tool: it reads, or it is the chat itself (speaking, reacting, delegating). Every other tool writes. */
export function isReadOnlyTool(capability: Pick<ToolCapability, "executionKind"> | undefined): boolean {
  return capability?.executionKind === "read" || capability?.executionKind === "communication";
}

const platforms = PLATFORMS.map((platform) => platform.id);
const registry = new Map<string, Readonly<ToolCapability>>();
function register(plugin: string, names: readonly string[], executionKind: ToolExecutionKind, adapted = platforms, contexts?: ToolCapability["contexts"]) {
  for (const name of names)
    registry.set(
      `${plugin}\0${name}`,
      Object.freeze({ platforms: Object.freeze([...adapted]), executionKind, ...(contexts ? { contexts: Object.freeze([...contexts]) } : {}) }),
    );
}

/** Core's features (not its chat mechanics) keep the platforms they declare instead of adapting to the current one. */
const fixedPlatforms = new Set<string>();
function fixed(names: readonly string[]) {
  for (const name of names) fixedPlatforms.add(`core\0${name}`);
}

function narrow(plugin: string, names: readonly string[], change: Pick<ToolCapability, "workers" | "owner">) {
  for (const name of names) {
    const key = `${plugin}\0${name}`;
    const declared = registry.get(key);
    if (!declared) throw new Error(`undeclared_tool: ${plugin}/${name}`);
    registry.set(key, Object.freeze({ ...declared, ...change }));
  }
}

/** Narrows which background tasks get already registered tools; see `ToolCapability.workers`. */
function onlyFor(plugin: string, names: readonly string[], workers: readonly TaskWorkerKind[]) {
  narrow(plugin, names, { workers: Object.freeze([...workers]) });
}

/** Keeps already registered tools to the owner's own conversations; see `ToolCapability.owner`. */
function ownerOnly(plugin: string, names: readonly string[]) {
  narrow(plugin, names, { owner: true });
}

// Platform-independent Core mechanics adapt to the current transport; extensions cannot claim a
// built-in merely by using its name because every lookup also requires its owning plugin ID.
register("core", ["send_message", "finish", "reply_owner", "task_create", "task_status", "task_control"], "communication");
// What a worker keeps whatever its kind of work (Core's WORKER_TOOLS): undeclared, the host's boundary took all but
// task_report away (preview, 2026-12-07).
register("core", ["task_report", "task_plan", "task_lessons", "group_say", "subagent"], "communication");
register("core", ["task_history", "group_history"], "read");
// Configuring 子 bots, driving coding sessions and rewriting AGENTS.md change things: writes, kept to the main conversation.
register("core", ["task_agent", "task_session", "coding_session_send", "update_instructions", "update_role_card"], "service");
register("core", ["coding_sessions", "coding_session_read"], "read");
register("core", ["schedule_list", "recall"], "read");
register("core", ["schedule_create", "schedule_update", "schedule_delete", "remember"], "service");
// The bot's own list and the chat's own preference: nothing outside changes, so no chat has to allow writing for them.
register("core", ["pin", "heartbeat_preferences"], "communication");
register("core", ["read", "read_tool_output", "ctx_search", "ctx_expand"], "read");
register("provider", ["web_search"], "read");
register("yesimbot-search-service", ["search_web", "search_images", "read_webpage", "import_image_reference"], "read");
register("core", ["read_file", "list_files"], "read");
register("core", ["bash", "write_file", "edit_file"], "content");
// Rendering uses an isolated service, without device/filesystem access.
register("core", ["render", "annotate_image"], "content");
register("core", ["computer_exec", "computer_job", "remote_file", "computer_browser", "computer_ui", "computer_switch"], "computer");
register("yesimbot-google", ["gmail", "google_calendar", "google_drive"], "read");
register("yesimbot-google", ["gmail_draft", "gmail_send", "gmail_modify", "google_calendar_write", "google_drive_write"], "service");
register("yesimbot-image-tools", ["generate_image", "edit_image"], "content");
register("yesimbot-sticker-manager", ["sticker_preview", "sticker_search"], "read");
register("yesimbot-sticker-manager", ["sticker_send"], "communication");
register("yesimbot-sticker-manager", ["sticker_steal", "sticker_manage"], "service");
register("yesimbot-console", ["list_conversations", "read_conversation", "search_conversations"], "read");
register("yesimbot-console", ["relay_to_conversation"], "service");
register("yesimbot-console", ["reply_owner"], "communication");
register("yesimbot-notification-links", ["notification_link"], "service");
register("yesimbot-web-chat", ["web_create_reaction"], "communication", ["web"], ["direct"]);
register("yesimbot-instance-management", ["instance_memory_read"], "read");
register("yesimbot-instance-management", ["instance_memory_write"], "service");
register("yesimbot-onebot-utils", ["onebot_get_forward_message", "onebot_ocr_image"], "read", ["onebot"]);
register("yesimbot-onebot-utils", ["onebot_create_reaction"], "communication", ["onebot"]);
register("yesimbot-onebot-utils", ["onebot_set_essence"], "service", ["onebot"], ["group"]);
register("yesimbot-onebot-utils", ["onebot_group_admin"], "service", ["onebot"], ["group"]);
register("yesimbot-onebot-utils", ["onebot_set_qq_profile"], "service", ["onebot"]);
register("yesimbot-xiaoheihe", ["xiaoheihe"], "read");
register("yesimbot-xiaoheihe", ["xiaoheihe_publish"], "service");

fixed(["update_role_card", "schedule_list", "schedule_create", "schedule_update", "schedule_delete", "recall", "remember", "pin", "heartbeat_preferences"]);
fixed(["read_file", "list_files", "bash", "write_file", "edit_file", "render", "annotate_image"]);
fixed(["computer_exec", "computer_job", "remote_file", "computer_browser", "computer_ui", "computer_switch"]);

// What reaches the whole instance: how its bot works, its other conversations, every conversation's memory, and the
// owner's own Claude Code, Codex and Muse sessions. The instance_* tools and mcp_servers declare the same themselves.
ownerOnly("core", ["update_instructions", "update_role_card", "coding_sessions", "coding_session_read", "coding_session_send"]);
ownerOnly("yesimbot-console", ["list_conversations", "read_conversation", "search_conversations", "relay_to_conversation"]);
ownerOnly("yesimbot-instance-management", ["instance_memory_read", "instance_memory_write"]);
// A public address anyone may post to, each post a turn of the bot: elsewhere the owner opens one in the settings.
ownerOnly("yesimbot-notification-links", ["notification_link"]);

// Background tasks get every tool but these: configuring bots, deleting plans, and chat itself (stickers, long-term
// memory, the bot's card) stay with the main conversation, and a schedule run speaks only through it.
onlyFor("core", ["task_agent", "task_session", "coding_session_send", "update_instructions", "update_role_card", "coding_sessions", "coding_session_read"], []);
onlyFor("core", ["schedule_delete"], []);
onlyFor("yesimbot-console", ["relay_to_conversation"], ["task"]);
onlyFor("yesimbot-sticker-manager", ["sticker_preview", "sticker_search", "sticker_steal", "sticker_manage"], []);
// A silent schedule (a heartbeat above all) looks for what the person cares about in memory; writing it stays with the chat.
onlyFor("core", ["recall"], ["schedule"]);
onlyFor("core", ["remember", "heartbeat_preferences"], []);
onlyFor("core", ["pin"], ["schedule"]);

/** Every built-in tool declaration (fresh copies): the one table of which tool runs where. */
export function builtinToolDeclarations(currentPlatform?: string): { pluginId: string; name: string; capability: ToolCapability }[] {
  return [...registry.keys()].map((key) => {
    const [pluginId, name] = key.split("\0") as [string, string];
    return { pluginId, name, capability: builtinToolCapability(pluginId, name, currentPlatform)! };
  });
}

/** A fresh declaration prevents callers from mutating another runtime's built-in metadata. */
export function builtinToolCapability(pluginId: string, name: string, currentPlatform?: string): ToolCapability | undefined {
  const declared = registry.get(`${pluginId}\0${name}`);
  if (!declared) return;
  return {
    ...declared,
    platforms: pluginId === "core" && currentPlatform && !fixedPlatforms.has(`core\0${name}`) ? [currentPlatform] : [...declared.platforms],
    ...(declared.contexts ? { contexts: [...declared.contexts] } : {}),
    ...(declared.workers ? { workers: [...declared.workers] } : {}),
  };
}

/** Device transport names remain separate from model-facing tool names and local consent. */
export function deviceToolCapability(capability: string, method: string, currentPlatform: string): ToolCapability | undefined {
  if (capability === "workspace.files" && ["read", "write", "list", "mkdir"].includes(method))
    return { platforms: [currentPlatform], executionKind: ["read", "list"].includes(method) ? "read" : "content" };
  if (capability.startsWith("computer.")) return { platforms: [currentPlatform], executionKind: "computer" };
}
