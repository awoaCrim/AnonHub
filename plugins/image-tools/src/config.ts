import { defineModuleConfig } from "@yesimbot/foundation";
import { z } from "zod/v4";

// The Images models come from YesImBot's model purposes; which chats get generate_image / edit_image is the tool policy's job.
export const moduleConfig = defineModuleConfig(
  "yesimbot-image-tools",
  z.looseObject({
    /** Generation (its reference reads included) and edit provider requests. */
    requestTimeoutSeconds: z.number().min(1).default(120).meta({ title: "图像生成超时", unit: "秒" }),
  }),
);

export type Config = z.output<typeof moduleConfig.schema>;
