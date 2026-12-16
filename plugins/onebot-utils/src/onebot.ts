export interface OneBotSenderInfo {
  readonly user_id: number | string;
  readonly nickname?: string;
  readonly card?: string;
}

/** The forward calls this plugin makes over the account's OneBot actions. */
export interface OneBotCalls {
  /** The forward's nodes; anything but a list when QQ has none. */
  getForwardMsg(forwardId: string): Promise<unknown>;
  getImage(file: string): Promise<{ readonly url?: string } | undefined>;
}
