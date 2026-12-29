/** A background task's state in words, wherever one is shown. */
export const TASK_STATUS: Record<string, string> = {
  queued: "等待执行",
  running: "执行中",
  succeeded: "已完成",
  failed: "未完成",
  cancelled: "已取消",
  unknown: "已中断",
};

/** Whether it runs or waits to run. */
export const taskLive = (status: string) => status === "queued" || status === "running";
