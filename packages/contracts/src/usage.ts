export interface NormalizedUsage {
  inputTokens: number;
  outputTokens: number;
  noCacheTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface TokenCounts extends NormalizedUsage {
  calls: number;
}

export interface RateSnapshot {
  inputPerMinute: number;
  outputPerMinute: number;
  totalPerMinute: number;
  noCachePerMinute: number;
  cacheReadPerMinute: number;
}

export interface UsageByModel {
  model: string;
  kind: "chat" | "embedding";
  counts: TokenCounts;
}

/** Where the time between a message and its first reply went (Core's `TurnTiming`). */
export interface ReplyTimeParts {
  heldMs: number;
  queuedMs: number;
  contextMs: number;
  modelMs: number;
  toolsMs: number;
  sendMs: number;
}

export interface ReplyTime extends ReplyTimeParts {
  receivedAt: number;
  firstReplyMs: number;
  slowestTool?: { name: string; ms: number };
}

/** How long chat messages waited for their first reply over the last `days` days. */
export interface ReplyTimes {
  days: number;
  count: number;
  medianMs: number;
  /** Nine in ten replies took no longer. */
  p90Ms: number;
  /** All these replies' time together, by where it went. */
  parts: ReplyTimeParts;
  /** Longest first. */
  slowest: ReplyTime[];
}

export interface UsagePayload {
  /** Null before the first reply. */
  replies: ReplyTimes | null;
  today: TokenCounts;
  recent: Array<TokenCounts & { date: number }>;
  byHour: Array<TokenCounts & { hour: number }>;
  byModel: UsageByModel[];
  rate: RateSnapshot;
}
