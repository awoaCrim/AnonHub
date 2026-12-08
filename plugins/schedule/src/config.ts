import { defineModuleConfig } from "@yesimbot/foundation";
import { z } from "zod/v4";

export const moduleConfig = defineModuleConfig(
  "yesimbot-schedule",
  z.looseObject({
    minCronIntervalMinutes: z.number().int().min(1).default(15).meta({ title: "周期任务最短间隔", unit: "分钟" }),
    maxEnabledSchedules: z.number().int().min(1).default(20).meta({ title: "每会话定时任务上限", unit: "个" }),
  }),
);

export type Config = z.output<typeof moduleConfig.schema>;
