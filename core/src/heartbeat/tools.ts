import type { AgentTool } from "@yesimbot/agent-runtime";
import { z } from "zod/v4";

import { CLOCK_TIME, type HeartbeatLimits } from "./gate.js";
import type { Heartbeats } from "./index.js";

const PREFERENCE_SCHEMA = z.strictObject({
  quietHours: z
    .union([z.strictObject({ start: z.string().regex(CLOCK_TIME), end: z.string().regex(CLOCK_TIME) }), z.literal("none")])
    .nullable()
    .describe('免打扰时段，如 {"start":"23:00","end":"08:00"}；none 表示不要')
    .optional(),
  dailyNotices: z.int().min(0).nullable().describe("每天最多主动说几次；0 表示只说紧急的").optional(),
  cooldownMinutes: z.int().min(0).nullable().describe("说过一次后至少隔多少分钟").optional(),
});

/** How much the conversation wants to hear from its heartbeats; `changed` puts new quiet hours to work. */
export function createPreferenceTool(heartbeats: Heartbeats, channel: string, changed: () => Promise<void>): AgentTool<z.infer<typeof PREFERENCE_SCHEMA>> {
  return {
    name: "heartbeat_preferences",
    description: "本会话心跳的打扰偏好，对方提出时改。只填要改的，填 null 恢复默认，不带参数查看。免打扰时段里心跳不运行；只管心跳，不影响定时任务。",
    inputSchema: PREFERENCE_SCHEMA,
    execute: async ({ quietHours, dailyNotices, cooldownMinutes }) => {
      if (quietHours === undefined && dailyNotices === undefined && cooldownMinutes === undefined) return view(heartbeats.limits(channel));
      const quiet =
        quietHours === undefined
          ? {}
          : quietHours === null
            ? { quietStart: null, quietEnd: null }
            : quietHours === "none"
              ? { quietStart: "00:00", quietEnd: "00:00" }
              : { quietStart: quietHours.start, quietEnd: quietHours.end };
      const limits = heartbeats.prefer(channel, { ...quiet, dailyNotices, cooldownMinutes });
      await changed();
      return view(limits);
    },
  };
}

function view(limits: HeartbeatLimits) {
  const { quietStart, quietEnd, dailyNotices, cooldownMinutes } = limits;
  return { quietHours: quietStart === quietEnd ? "none" : { start: quietStart, end: quietEnd }, dailyNotices, cooldownMinutes };
}
