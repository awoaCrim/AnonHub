/** A request waiting for the owner, as the console's card shows it. */
export interface ApprovalView {
  readonly id: string;
  /** What the chat's `确认 <短码>` names. */
  readonly code: string;
  readonly channel: string;
  /** Whose conversation asked. */
  readonly scope?: ApprovalScope;
  readonly createdAt: number;
  readonly server: string;
  readonly tool: string;
  /** The call's arguments as JSON; known secrets masked. */
  readonly detail: string;
}

/** Whose conversation a request came from, to name it by. */
export interface ApprovalScope {
  readonly type: "direct" | "guild" | "channel";
  readonly platform: string;
  readonly channelId: string;
  readonly guildId?: string;
  readonly userId?: string;
  readonly selfId?: string;
}

export interface ApprovalsSnapshot {
  readonly pending: readonly ApprovalView[];
  /** The MCP tools the owner always allows. */
  readonly rules: readonly { readonly id: string; readonly server: string; readonly tool: string; readonly createdAt: number }[];
}
