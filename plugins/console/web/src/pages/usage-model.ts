import type { ReplyTime, ReplyTimeParts, TokenCounts, UsagePayload } from "@yesimbot/contracts";

import { formatDuration } from "../lib/duration";

const REPLY_PARTS: ReadonlyArray<[keyof ReplyTimeParts, string]> = [
  ["heldMs", "等消息说完"],
  ["queuedMs", "等上一轮"],
  ["contextMs", "整理历史"],
  ["modelMs", "模型"],
  ["toolsMs", "工具"],
  ["sendMs", "发送"],
];

export function compact(value: number): string {
  if (value >= 1e9) return `${(value / 1e9).toFixed(1)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return String(Math.round(value));
}

export function cacheHitRate(counts: Pick<TokenCounts, "cacheReadTokens" | "noCacheTokens">): string {
  const total = counts.cacheReadTokens + counts.noCacheTokens;
  return total > 0 ? `${((counts.cacheReadTokens / total) * 100).toFixed(1)}%` : "—";
}

/** `date` counts local calendar days since the epoch: `10/25`. */
const dayLabel = (date: number) => new Date(date * 86_400_000).toLocaleDateString("zh-CN", { month: "numeric", day: "numeric", timeZone: "UTC" });

/** Oldest first. The payload lists today first. */
export function dailySeries(payload: UsagePayload) {
  const days = payload.recent.slice().reverse();
  return {
    labels: days.map((day) => dayLabel(day.date)),
    input: days.map((day) => [day.cacheReadTokens, day.noCacheTokens]),
    output: days.map((day) => [day.outputTokens]),
  };
}

export function hourlySeries(payload: UsagePayload) {
  return {
    labels: payload.byHour.map((entry) => `${entry.hour}:00`),
    input: payload.byHour.map((hour) => [hour.cacheReadTokens, hour.noCacheTokens]),
    output: payload.byHour.map((hour) => [hour.outputTokens]),
  };
}

/** Where the replies' time went, largest first; parts under one percent are left out. */
export function replyShares(parts: ReplyTimeParts): string[] {
  const total = REPLY_PARTS.reduce((sum, [part]) => sum + parts[part], 0);
  return REPLY_PARTS.map(([part, label]) => ({ label, share: total ? Math.round((parts[part] / total) * 100) : 0 }))
    .filter((item) => item.share > 0)
    .sort((a, b) => b.share - a.share)
    .map((item) => `${item.label} ${item.share}%`);
}

/** The parts of one slow reply that took a second or longer, longest first; the tool that took most of its time by name. */
export function slowReplyDetail(reply: ReplyTime, toolName: (name: string) => string): string {
  return REPLY_PARTS.filter(([part]) => reply[part] >= 1000)
    .sort(([a], [b]) => reply[b] - reply[a])
    .map(
      ([part, label]) =>
        `${part === "toolsMs" && reply.slowestTool ? `${label}（${toolName(reply.slowestTool.name)}）` : `${label} `}${formatDuration(reply[part])}`,
    )
    .join(" · ");
}

export function modelRows(payload: UsagePayload) {
  return payload.byModel
    .slice()
    .sort((a, b) => b.counts.inputTokens + b.counts.outputTokens - (a.counts.inputTokens + a.counts.outputTokens))
    .map((row) => ({ ...row, total: row.counts.inputTokens + row.counts.outputTokens, hit: cacheHitRate(row.counts) }));
}
