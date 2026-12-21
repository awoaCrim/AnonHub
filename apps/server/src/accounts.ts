import { AppError, defineErrors } from "@yesimbot/foundation";
import type { ChatAccount } from "koishi-plugin-yesimbot/kernel";

export const ACCOUNT_ERRORS = defineErrors({
  host_account_duplicate: { model: "同一个账号接入了两次。", user: "同一个账号接入了两次。", status: 409 },
});

/** The chat accounts connectors list, by platform and account ID, and which of them can send now. */
export class Accounts {
  private readonly accounts = new Map<string, ChatAccount>();
  private readonly connected = new Set<ChatAccount>();
  private readonly listeners = new Set<(account: ChatAccount) => void>();

  public register(account: ChatAccount): () => void {
    const key = accountKey(account.platform, account.selfId);
    if (this.accounts.has(key)) throw new AppError(ACCOUNT_ERRORS.host_account_duplicate, { effect: "none", detail: key });
    this.accounts.set(key, account);
    return () => {
      this.connected.delete(account);
      if (this.accounts.get(key) === account) this.accounts.delete(key);
    };
  }

  /** A listed account can send now, or no longer can; coming online tells the listeners. */
  public presence(account: ChatAccount, online: boolean): void {
    if (!online) {
      this.connected.delete(account);
      return;
    }
    if (this.accounts.get(accountKey(account.platform, account.selfId)) !== account || this.connected.has(account)) return;
    this.connected.add(account);
    for (const listener of this.listeners) listener(account);
  }

  /** Each account that comes online from now on; the returned function stops it. */
  public onOnline(listener: (account: ChatAccount) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The accounts that can send now. */
  public online(): ChatAccount[] {
    return [...this.connected];
  }

  public find(platform: string, selfId: string): ChatAccount | undefined {
    return this.accounts.get(accountKey(platform, selfId));
  }

  /** The account a shared conversation of `platform` belongs to: this host has no group assignment, so the platform's only one. */
  public sole(platform: string): ChatAccount | undefined {
    const matching = this.list().filter((account) => account.platform === platform);
    return matching.length === 1 ? matching[0] : undefined;
  }

  public list(): ChatAccount[] {
    return [...this.accounts.values()];
  }
}

function accountKey(platform: string, selfId: string): string {
  return `${platform}\u0000${selfId}`;
}
