import { z } from "zod/v4";

/**
 * A worker's plan for its task, rewritten whole by `task_plan` as it goes. It lives on the task record, so a compaction
 * or a restart does not lose it, and the main conversation sees how far the task is.
 */
export const taskPlanSchema = z
  .array(
    z.strictObject({
      text: z.string().trim().min(1).max(500),
      status: z.enum(["pending", "in_progress", "done"]),
    }),
  )
  .max(100);

const MARKS = { done: "[完成]", in_progress: "[进行中]", pending: "[未开始]" } as const;

export type TaskPlan = z.infer<typeof taskPlanSchema>;

/** The plan as the worker reads it back after a compaction. */
export function planText(plan: TaskPlan): string {
  return plan.map((item) => `- ${MARKS[item.status]} ${item.text}`).join("\n");
}

/** How far the plan is, for a task overview: done of all, and the step in progress. */
export function planSummary(plan: TaskPlan): string {
  const done = plan.filter((item) => item.status === "done").length;
  const current = plan.find((item) => item.status === "in_progress");
  return `${done}/${plan.length} 步完成${current ? `，正在：${current.text}` : ""}`;
}
