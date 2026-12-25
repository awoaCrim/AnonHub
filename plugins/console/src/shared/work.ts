/**
 * One step of the bot's work as the console shows it: a tool call with what it asked for and what came back, cut down
 * for display (Core's `WorkStep`). Background tasks list theirs in order.
 */
export interface WorkStep {
  /** The tool call ID. */
  id: string;
  tool: string;
  input: unknown;
  /** `unknown`: recorded without a result (the run stopped while it ran). */
  status: "running" | "ok" | "failed" | "unknown";
  output?: unknown;
  at?: number;
}

/** `GET /yesimbot/api/v1/tasks/steps?id&from`: the steps from `from` on, of `total`. */
export interface TaskStepsResponse {
  steps: WorkStep[];
  total: number;
}

/** `?id&uri`: a picture of a task's step by its `artifact://` or `asset://` address; `&download=1` saves it. */
export const TASK_PICTURE_PATH = "/yesimbot/api/v1/tasks/picture";
