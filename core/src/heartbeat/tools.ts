import type { AgentTool } from "@yesimbot/agent-runtime";
import { formatForModel, type Clock } from "@yesimbot/foundation";
import { z } from "zod/v4";

import { CLOCK_TIME, type HeartbeatLimits } from "./gate.js";
import type { Heartbeats } from "./index.js";
import { SHORT_ID_LENGTH } from "./store.js";

const WATCH_SCHEMA = z
  .strictObject({
    id: z.string().describe("清单里那件事的 id，改它或了结它时填").optional(),
    what: z.string().trim().min(1).max(200).describe("是什么事").optional(),
    state: z.string().trim().max(1000).describe("做到哪一步，在等什么").optional(),
    done: z.boolean().describe("true 表示了结，从清单里去掉").optional(),
  })
  .refine((input) => input.id !== undefined || input.what !== undefined || (input.state === undefined && !input.done), { message: "没有 id 时要写 what" });

const PREFERENCE_SCHEMA = z.strictObject({
  quietHours: z
    .union([z.strictObject({ start: z.string().regex(CLOCK_TIME), end: z.string().regex(CLOCK_TIME) }), z.literal("none")])
    .nullable()
    .describe('免打扰时段，如 {"start":"23:00","end":"08:00"}；none 表示不要')
    .optional(),
  dailyNotices: z.int().min(0).nullable().describe("每天最多主动说几次；0 表示只说紧急的").optional(),
  cooldownMinutes: z.int().min(0).nullable().describe("说过一次后至少隔多少分钟").optional(),
});

/** The bot's own list of what its heartbeats look after. */
export function createWatchTool(heartbeats: Heartbeats, channel: string, clock: Clock): AgentTool<z.infer<typeof WATCH_SCHEMA>> {
  return {
    name: "heartbeat_watch",
    description:
      "本会话心跳在照看的事，每次心跳都会先看这份清单。不带参数列出全部；写 what 加一件；带 id 改 what 或 state，done=true 了结。放要持续跟进、没有固定时间的事；有固定时间的用 schedule_create。",
    inputSchema: WATCH_SCHEMA,
    execute: async (input) => ({
      items: heartbeats.watch(channel, input).map((item) => ({
        id: item.id.slice(0, SHORT_ID_LENGTH),
        what: item.what,
        state: item.state,
        ...(item.untold ? { untold: true } : {}),
        updatedAt: formatForModel(item.updatedAt, clock),
      })),
    }),
  };
}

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
