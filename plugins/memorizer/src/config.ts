import { defineModuleConfig } from "@yesimbot/foundation";
import { z } from "zod/v4";

export const moduleConfig = defineModuleConfig(
  "yesimbot-memorizer",
  z.looseObject({
    /** Lower-ranked active memories past this many in one ownership scope are soft-forgotten. */
    maxActivePerScope: z.number().int().min(1).default(1000).meta({ title: "每范围记忆上限", unit: "条" }),
    /** The memories listed at the start of each request, most retained first, up to this many characters; the rest via recall. */
    residentMaxChars: z.number().int().min(0).default(8000).meta({ title: "常驻记忆上限", unit: "字" }),
    /** In a group, the memories of at most this many of the latest speakers are listed. */
    residentPeople: z.number().int().min(0).default(5).meta({ title: "群聊常驻记忆人数", unit: "人" }),
    /** A turn after this long without requests lists changed memories again; the provider cache has lapsed by then. */
    residentIdleMinutes: z.number().int().min(1).default(15).meta({ title: "闲置后刷新常驻记忆", unit: "分钟" }),
  }),
);

export type Config = z.output<typeof moduleConfig.schema>;
