import { WEB_CHAT } from "@yesimbot/contracts/platforms";

import type { ChannelContext } from "../channels/context.js";
import type { ChannelAllowRule } from "../config.js";

type Scope = Pick<ChannelContext, "platform" | "type" | "channelId">;

/** A 回复范围 rule that lets this group use write tools (its key `skipSensitiveCheck` is the saved name). */
export function writesAllowedByRule(scope: Scope, rules: readonly ChannelAllowRule[] | undefined): boolean {
  return !!rules?.some(
    (rule) =>
      rule?.skipSensitiveCheck === true &&
      (rule.platform === "*" || rule.platform === scope.platform) &&
      (rule.channelId === "*" || rule.channelId === scope.channelId) &&
      (rule.isDirect === undefined || rule.isDirect === (scope.type === "direct")),
  );
}

/** Write tools are offered in the web chat, every direct chat and a group whose rule allows them; others only read. */
export function writeToolsOffered(scope: Scope, rules: readonly ChannelAllowRule[] | undefined): boolean {
  return scope.platform === WEB_CHAT.platform || scope.type === "direct" || writesAllowedByRule(scope, rules);
}
