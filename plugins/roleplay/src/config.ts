import { defineModuleConfig } from "@yesimbot/foundation";
import { z } from "zod/v4";

/** Which card is the main bot; the cards themselves are the directories under `data/yesimbot/characters`. */
const moduleConfig = defineModuleConfig(
  "yesimbot-roleplay",
  z.looseObject({
    characterCard: z.string().optional().meta({ title: "主 Bot 的角色卡", hidden: true }),
  }),
);

export type Config = z.output<typeof moduleConfig.schema>;

export { moduleConfig };
