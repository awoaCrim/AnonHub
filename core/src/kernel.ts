/** Core (`koishi-plugin-yesimbot/kernel`, and the package's main entry, which re-exports it): everything a host composes. */
export { YesImBotCore, type ConversationAccess, type ConversationArchiveRequest, type CoreHost, type CoreService } from "./core.js";

export type { ChatAccount, ConnectorAction, ConnectorActions, SameAccount, WebChatAccount } from "./accounts.js";

export { moduleConfig, type Config } from "./config.js";

export type { CoreEventBus } from "./events.js";

export {
  defineConnector,
  defineExtension,
  type Connector,
  type ConnectorContext,
  type ConnectorSocket,
  type CoreEvents,
  type Extension,
  type ExtensionContext,
  type Undo,
} from "./extension.js";

export type {
  ChannelPlugin,
  ChannelPluginSetupContext,
  ToolGroup,
  ReplyDeliverySetupContext,
  ReplyPart,
  ReplyStickerFrame,
  ReplyStickerView,
  ReplyStickerProvider,
  ReplyStickerLease,
  ReplyStickerTransport,
  ReplyToolsOptions,
  ReplyToolSet,
  ImagePreviewCapability,
  ImagePreviewFrame,
  ImagePreviewRequest,
  ImageDescribeRequest,
  MainAgentRoleProfile,
  MainAgentRoleProvider,
  WillBatchDecision,
  WillDebug,
  WillEngine,
  WillPlugin,
  WillReservationOutcome,
  WillState,
} from "./agents/index.js";

export { extractProtectedTokens } from "./agents/index.js";

export { SCHEDULE_ERRORS } from "./schedule/errors.js";

export { backgroundProfile, CONVERSATION_PROFILE, type Access, type CapabilityProfile } from "./agents/profile.js";

export { withAbortSignal } from "./abort.js";

export { normalizeReplyParts, validateReplyParts, createReplyTools, ReplyCoordinator, REPLY_MAX_PHASE_BYTES, REPLY_MAX_UNITS } from "./agents/index.js";

export { replyPlatformIds } from "./conversations/reply-receipt.js";

export { alsoInput, textRanker } from "./conversations/text-rank.js";

export type { ChannelContext, ChannelKey } from "./channels/index.js";

export { listSessionFiles, readChannelManifestFile, readFileTailLines, readSessionPage } from "./conversations/session-files.js";

export type {
  ChannelManifestSummary,
  JsonlLine,
  SessionFileInfo,
  SessionPage,
  SessionPageProjection,
  SessionPageRequest,
} from "./conversations/session-files.js";

export { deriveChannelKey } from "./channels/index.js";

export type { ConversationReadOptions } from "./conversations/index.js";

export type { MessageBatchController, MessageBatchInput, MessageBatchPlugin, MessageBatchSetupExtensions } from "./message-batches/index.js";

export * from "./messages/index.js";

export type { ContextRegionReview, ContextRegionReviewer, ContextRegionReviewInput, ContextRegionReviewTool } from "./runtimes/region-review.js";

export type { Inbound, PostResult, WhisperResult } from "./messengers/index.js";

export type { ContextPart, ContextSlot, ContextStep, PromptSegmentSource } from "./agents/context-part.js";

export type { PromptPreview, PromptSegment } from "./runtimes/context-assembler.js";

export type * from "./models/index.js";

export {
  getSupportedThinkingLevels,
  imageTransportError,
  imageTransportFailure,
  MODEL_ERRORS,
  resolveThinkingLevel,
  THINKING_LEVELS,
  type ImageTransportCode,
} from "./models/index.js";

export { hasCompletedImageRead } from "./agents/image-read-evidence.js";

export { RESOURCE_ERRORS, RESOURCE_MAX_BYTES, resourceError, resourceErrorCode, type ResourceReadErrorCode } from "./resources/index.js";

export { fetchPlatformMedia } from "./resources/platform-media.js";

export { isPdf, pdfText } from "./resources/pdf.js";

export { MEDIA_ERRORS, type MediaFetcher } from "./resources/input.js";

export { isPublicAddress } from "@yesimbot/foundation";

export { errorUserText } from "./errors.js";

export { assertPublicHost } from "./resources/remote-image.js";

export { firstFrameToPng, isStillConvertible, stillImageToPng, type StillConvertible, type StillImageType } from "./resources/image-transcode.js";

export type * from "./resources/index.js";

export {
  type BuiltInDevice,
  Devices,
  RuntimeIdentity,
  type DeviceTransport,
  type ScreenSource,
  type WorkspaceComputerSwitch,
  type WorkspaceSwitchControl,
} from "./devices.js";

export type { ChannelOverride } from "./overrides.js";

export { isAssetId, partElement, partsFromElements, partsMarkup, partsPlainText, textPart } from "@yesimbot/contracts/parts";

export { PLATFORMS, type PlatformDefinition } from "@yesimbot/contracts/platforms";

export { writesAllowedByRule, writeToolsOffered } from "./tools/writes.js";

export { COMMAND_DESCRIPTION } from "./tools/command-description.js";

export type {
  ChoicesPart,
  FilePart,
  ImagePart,
  MentionPart,
  Part,
  PartElement,
  PlatformPart,
  QuotePart,
  TextPart,
  VideoPart,
  WorkspaceFilePart,
} from "@yesimbot/contracts/parts";

export { thinkingLevelMapConfig } from "./config-forms.js";

export {
  capabilityBoundary,
  declareBuiltinTools,
  createToolPolicyHooks,
  guardToolPolicy,
  hasAllowedTools,
  protectPluginTools,
  toolActors,
  toolAllowed,
  type ToolDescriptor,
  type ToolCapability,
} from "./tool-policy.js";

export { modelFetch } from "@yesimbot/foundation";

export { taskDelegation, type TaskRecord, type TaskKind, type TaskStatus } from "./tasks/store.js";

export type { CharacterBot, CharacterBots, GroupMessage } from "./tasks/agents.js";

export { AGENT_PERSONA_MAX, AGENT_TITLE_MAX, toolSelected } from "./tasks/agents.js";
export { MAX_TEMPERATURE } from "./models/config.js";

export { MAX_TASK_INSTRUCTION } from "./tasks/limits.js";
export { THREAD_TITLE_MAX, type TaskThread } from "./tasks/threads.js";

export { groupChatBrief, groupLine, MAIN_BOT_NAME, pagedLines, type GroupWord } from "./tasks/groups.js";

export type { TaskGroup, TaskGroups } from "./tasks/groups.js";

export type { ScheduledRun, ScheduledRunResult } from "./tasks/manager.js";

export type { ScheduleManager } from "./schedule/service.js";

export type { ScheduleScope } from "./schedule/store.js";

export { taskReceipt } from "./tasks/view.js";

export { planSummary } from "./tasks/plan.js";

export type { TaskProgress, TaskProgressDetail } from "./tasks/progress.js";

export type { DiskSkill, ModuleSkill, Skill, SkillfulPlugin } from "./skills/index.js";

export { SKILL_ERRORS } from "./skills/errors.js";

export { APPROVAL_ERRORS, Approvals, approvalChannel } from "./approvals/index.js";

export type { ApprovalRecord, ApprovalRule, ApprovalStatus, ApprovalSubject, ApprovalVia } from "./approvals/index.js";

export type { TaskSource } from "./tasks/source.js";

export { taskSourceMatchesScope } from "./tasks/source.js";

export { toolResult, workValue, type WorkStep } from "./tasks/steps.js";
