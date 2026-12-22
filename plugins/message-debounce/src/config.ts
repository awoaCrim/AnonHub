import { defineModuleConfig } from "@yesimbot/foundation";
import { z } from "zod/v4";

export const moduleConfig = defineModuleConfig(
  "yesimbot-message-debounce",
  z.looseObject({
    quietSeconds: z.number().min(0.1).max(3_600).default(15).meta({ title: "回复等待时间", unit: "秒" }),
    maxWaitSeconds: z.number().min(0.1).max(3_600).default(30).meta({ title: "最多等待", unit: "秒" }),
  }),
);

export type Config = z.output<typeof moduleConfig.schema>;
