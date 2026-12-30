import { isOwnerChat } from "@yesimbot/contracts/platforms";

import type { Config } from "../config.js";
import type { ChannelContext } from "./context.js";

/** An account on a chat platform that the owner registered as theirs. */
export type OwnerAccount = Config["ownerAccounts"][number];

/**
 * Whether this is one of the owner's own conversations: their web chat, or a private chat with an account registered as
 * theirs. A group never is one, whoever speaks there.
 */
export function isOwnerConversation(
  scope: Pick<ChannelContext, "platform" | "type"> & { userId?: string },
  accounts: readonly OwnerAccount[] | undefined,
): boolean {
  if (isOwnerChat(scope.platform, scope.type)) return true;
  return scope.type === "direct" && !!scope.userId && !!accounts?.some((account) => account.platform === scope.platform && account.userId === scope.userId);
}
