import type { GoogleSnapshot } from "../../../src/shared/google";
import type { PluginConfigEntry } from "../../../src/shared/plugin-config";

/** What an opened 能力 card shows besides its switch. */
export type AbilityBody = "settings" | "stickers" | "computer" | "google" | "xiaoheihe";

export interface Ability {
  /** The plugin it belongs to, or the key of a feature of Core's own. */
  readonly plugin: string;
  readonly title: string;
  readonly body: AbilityBody;
  /** Part of Core: always on, no switch. */
  readonly builtIn?: true;
}

export const ABILITIES: readonly Ability[] = [
  { plugin: "yesimbot-search-service", title: "网络搜索", body: "settings" },
  // Its models are chosen on 模型 › 模型用途, only there.
  { plugin: "yesimbot-image-tools", title: "图像生成", body: "settings" },
  { plugin: "yesimbot-sticker-manager", title: "表情包", body: "stickers" },
  { plugin: "yesimbot-onebot-utils", title: "QQ 专属功能", body: "settings" },
  { plugin: "yesimbot-xiaoheihe", title: "小黑盒", body: "xiaoheihe" },
  { plugin: "computer", title: "电脑控制", body: "computer", builtIn: true },
  { plugin: "yesimbot-google", title: "Google 服务", body: "google" },
  { plugin: "yesimbot-mcp-client", title: "MCP 服务", body: "settings" },
];

/** A problem the owner has to act on; shown at the top of 能力 and as a dot beside it in the settings list. */
export function abilityIssue(ability: Ability, entry: PluginConfigEntry | undefined, google?: GoogleSnapshot): string | undefined {
  if (!entry?.enabled) return;
  if (entry.status === "failed") return "运行失败";
  if (entry.needsConfig) return "需要设置";
  if (ability.plugin !== "yesimbot-google" || !google?.available) return;
  if (!google.configured) return "尚未设置 Google 应用";
  const broken = google.accounts.filter((account) => account.needsReconnect).length;
  if (broken) return `${broken} 个账号需要重新连接`;
  if (!google.accounts.length) return "尚未连接 Google 账号";
}
