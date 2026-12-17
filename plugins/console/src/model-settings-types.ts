export type ModelCapability = "text" | "tool" | "image";

export type ModelCapabilityFailure =
  | "authentication"
  | "permission"
  | "quota"
  | "context_limit"
  | "rate_limit"
  | "unavailable"
  | "invalid_request"
  | "invalid_response"
  | "network"
  | "timeout"
  | "refused"
  | "cancelled"
  | "invalid_result";

/** The managed editor's public contract. Stored credentials and opaque SDK options never leave the server. */
export interface ModelSettingsModel {
  /** Revision-bound identity for preserving native options when renaming. Omit for new models. */
  key?: string;
  id: string;
  toolCall?: boolean;
  reasoning?: boolean;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  thinkingLevelMap?: Partial<Record<"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max", string | null>>;
  /** The model's window, in tokens; the context budgets of conversations and background tasks follow it. */
  contextWindow?: number;
  /** The most one answer may write, in tokens, thinking included. */
  maxOutputTokens?: number;
  /** Sampling settings sent with every request; absent ones are the provider's own. */
  temperature?: number;
  topP?: number;
  topK?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
}

/**
 * A chat model's numbers: its window, then the settings sent with its requests. The range each accepts, what applies
 * when it is not set (shown in its empty field) and what it does, for someone who never set one. `integer` ones take
 * whole numbers.
 */
export const MODEL_PARAMETERS = [
  {
    key: "contextWindow",
    title: "上下文窗口",
    min: 65536,
    max: 100000000,
    integer: true,
    unit: "token",
    unset: "200000",
    meaning: "模型一次最多能读多少，对话和后台任务按它安排上下文",
  },
  {
    key: "maxOutputTokens",
    title: "最大输出",
    min: 1,
    max: 1000000,
    integer: true,
    unit: "token",
    unset: "32768",
    meaning: "一次回答最多写多少，思考也算在内",
  },
  { key: "temperature", title: "温度", min: 0, max: 2, unset: "1", meaning: "越高回答越随意，越低越稳定" },
  { key: "topP", title: "top_p", min: 0, max: 1, unset: "1", meaning: "只在概率最高的一部分词里选，越小越保守；和温度调一个就够" },
  { key: "topK", title: "top_k", min: 1, max: 100000, integer: true, unset: "不限", meaning: "每一步只在概率最高的这么多个词里选" },
  { key: "frequencyPenalty", title: "频率惩罚", min: -2, max: 2, unset: "0", meaning: "正值让它少重复用过的词" },
  { key: "presencePenalty", title: "存在惩罚", min: -2, max: 2, unset: "0", meaning: "正值让它更愿意说新的内容" },
] as const;

export interface ModelSettingsOptions {
  format?: "chat" | "responses";
  webSearch?: boolean;
  /** Masked by the privacy extension while it runs. */
  privacy?: boolean;
  thinking?: "auto" | "none" | "low" | "medium" | "high" | "xhigh" | "max";
  imageToolResultSupport?: "native" | "unsupported" | "unknown";
  imageToolResultPlacement?: "tool-output" | "user-message";
  imageToolResultMediaTypes?: string[];
}

/** Images API models are separate from chat models that understand pictures. */
export interface ModelSettingsImageModel {
  key?: string;
  id: string;
  name?: string;
  hidden?: boolean;
}

export interface ModelSettingsConnection {
  key: string;
  enabled: boolean;
  type: string;
  id: string;
  baseURL: string;
  hasApiKey: boolean;
  /** Input only. Omission retains the saved credential. An explicit string replaces it. */
  apiKey?: string;
  chatModels: ModelSettingsModel[];
  embeddingModels: ModelSettingsModel[];
  /** Older clients may omit this table; omission preserves the saved Images models. */
  imageModels?: ModelSettingsImageModel[];
  options: ModelSettingsOptions;
  registered?: boolean;
}

export interface ModelSettingsRoles {
  chatModel: string;
  auxiliaryModel: string;
  visionModel: string;
  embeddingModel: string;
  /** Omission from an older client preserves the saved choice; an empty value disables generation. */
  imageModel?: string;
  /** Empty follows imageModel. */
  imageEditModel?: string;
}

export interface ModelSettingsSave {
  revision: string;
  connections: ModelSettingsConnection[];
  roles: ModelSettingsRoles;
  /** Ordered background-worker model references. Omission retains the saved list; empty follows the current model. */
  taskModels?: string[];
  /** Named routes a 子 bot's model can be: models in order, the first that works taking the work. Omission retains them. */
  taskRoutes?: TaskRoute[];
}

export interface TaskRoute {
  name: string;
  models: string[];
}

export interface ModelSettingsSnapshot extends ModelSettingsSave {
  writable: boolean;
  contextManaged?: boolean;
  reason?: string;
}

/** Lists a provider's models. Without `apiKey`, the saved key of connection `key` is used if its address is unchanged. */
export interface ModelProbeRequest {
  type: string;
  baseURL: string;
  apiKey?: string;
  key?: string;
}

export interface ModelProbeResult {
  ok: boolean;
  models: string[];
  /** `forbidden` is set by the browser client when the console itself refused the request (session or origin). */
  error?: "invalid_request" | "missing_key" | "unauthorized" | "not_found" | "timeout" | "network" | "bad_response" | "rate_limited" | "forbidden";
}

export interface ModelCapabilityProbeRequest {
  /** Saved connection only: capability checks run through the registered ModelService route. */
  key: string;
  model: string;
  capabilities: ModelCapability[];
}

export interface ModelCapabilityCheck {
  capability: ModelCapability;
  ok: boolean;
  error?: ModelCapabilityFailure;
  elapsedMs: number;
  requestIds: string[];
  /** An observed reasoning part is evidence; its absence does not prove lack of reasoning support. */
  reasoningObserved?: boolean;
}

export interface ModelCapabilityProbeResult {
  ok: boolean;
  checks: ModelCapabilityCheck[];
  error?: "invalid_request" | "not_registered" | "rate_limited" | "forbidden" | "network";
}
