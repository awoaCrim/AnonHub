export type Tone = "ok" | "warn" | "danger" | "";

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400),
    hours = Math.floor((seconds % 86400) / 3600),
    minutes = Math.floor((seconds % 3600) / 60);
  if (days) return `${days} 天 ${hours} 小时`;
  if (hours) return `${hours} 小时 ${minutes} 分钟`;
  return `${minutes} 分钟`;
}

// The panel API reports memory fractions, rather than byte counts.
export function formatMemoryRatio(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? `${(value * 100).toFixed(1)}%` : "未知";
}

export function modelIdentity(value: string | null): { provider?: string; modelId?: string } {
  if (!value) return {};
  const separator = value.indexOf(":");
  return separator > 0 && separator < value.length - 1 ? { provider: value.slice(0, separator), modelId: value.slice(separator + 1) } : { modelId: value };
}
