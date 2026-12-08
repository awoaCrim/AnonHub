import { defineModuleConfig } from "@yesimbot/foundation";
import { z } from "zod/v4";

export const moduleConfig = defineModuleConfig(
  "yesimbot-memorizer",
  z.looseObject({
    /** Lower-ranked active memories past this many in one ownership scope are soft-forgotten. */
    maxActivePerScope: z.number().int().min(1).default(1000).meta({ title: "每范围记忆上限", unit: "条" }),
  }),
);

export type Config = z.output<typeof moduleConfig.schema>;
