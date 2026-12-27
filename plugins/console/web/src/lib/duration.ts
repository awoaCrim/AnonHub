/** A length of time as read on a page: 「8 秒」「3 分 12 秒」. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return "不足 1 秒";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}
