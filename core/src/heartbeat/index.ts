import { formatForModel, type Clock } from "@yesimbot/foundation";

import { noticeGate, quietUntil, type Gate, type HeartbeatLimits } from "./gate.js";
import { HeartbeatStore, SHORT_ID_LENGTH, type HeartbeatPreferences, type WatchItem } from "./store.js";

/** How many of the latest things told a heartbeat reads; repeats are checked against all of them. */
const LISTED_NOTICES = 30;

/** What a heartbeat wants told: its short name, which is told once, and whether waiting would do harm. */
export interface HeartbeatNotice {
  readonly topic: string;
  readonly urgent: boolean;
}

/** One conversation's gate, for the run that has something to tell. */
export interface NoticeGate {
  /** When this was told before, if it was. */
  toldAt(topic: string): number | undefined;
  /** Whether it is told now; one that is not is kept for a later heartbeat. */
  admit(notice: HeartbeatNotice, finding: string): boolean;
}

export type { HeartbeatLimits } from "./gate.js";
export type { HeartbeatPreferences, WatchItem } from "./store.js";

/**
 * What decides when heartbeats run and speak, without a model: quiet hours, how often a day and how far apart, what was
 * already told, and the watchlist they work from. Conversations are named by `channelStorageDirectory`.
 */
export class Heartbeats {
  private readonly store: HeartbeatStore;

  public constructor(
    private readonly settings: HeartbeatLimits,
    private readonly clock: Clock,
  ) {
    this.store = new HeartbeatStore(clock);
  }

  public limits(channel: string): HeartbeatLimits {
    return { ...this.settings, ...this.store.preferences(channel) };
  }

  /** Changes a conversation's own choices; `null` goes back to the setting. */
  public prefer(channel: string, patch: { [K in keyof HeartbeatLimits]?: HeartbeatLimits[K] | null }): HeartbeatLimits {
    const changes = Object.entries(patch).filter(([, value]) => value !== undefined);
    const next = Object.entries({ ...this.store.preferences(channel), ...Object.fromEntries(changes) }).filter(([, value]) => value !== null);
    this.store.setPreferences(channel, Object.fromEntries(next) as HeartbeatPreferences);
    return this.limits(channel);
  }

  public quietUntil(channel: string): number | undefined {
    return quietUntil(this.limits(channel), this.clock);
  }

  public gate(channel: string): Gate {
    return noticeGate(this.limits(channel), this.store.count(channel), this.clock);
  }

  public watched(channel: string): WatchItem[] {
    return this.store.watched(channel);
  }

  public watch(channel: string, input: { id?: string; what?: string; state?: string; done?: boolean }): WatchItem[] {
    if (input.id === undefined) {
      if (input.what !== undefined) this.store.add(channel, input.what, input.state ?? "");
    } else if (input.done) this.store.remove(channel, input.id);
    else this.store.change(channel, input.id, input);
    return this.store.watched(channel);
  }

  public notices(channel: string): NoticeGate {
    return {
      toldAt: (topic) => this.store.toldAt(channel, topic),
      admit: ({ topic, urgent }, finding) => {
        if (urgent || this.gate(channel).open) return true;
        this.store.keep(channel, topic, finding);
        return false;
      },
    };
  }

  /** The conversation's bot heard of it: told, or judged not worth telling; either way it no longer waits. */
  public settled(channel: string, topic: string | undefined, delivered: boolean): void {
    if (topic !== undefined) this.store.dropUntold(channel, topic);
    if (delivered) this.store.sent(channel, topic);
  }

  /** What a heartbeat reads first: the watchlist, what it may say now and what it already said. */
  public summary(channel: string): string {
    const items = this.store.watched(channel);
    const line = (item: WatchItem) => `- [${item.id.slice(0, SHORT_ID_LENGTH)}] ${item.what}${item.state ? `：${item.state}` : ""}`;
    const watching = items.filter((item) => !item.untold);
    const untold = items.filter((item) => item.untold);
    const limits = this.limits(channel);
    const gate = this.gate(channel);
    const told = this.store.recent(channel, LISTED_NOTICES).filter((notice) => notice.topic !== undefined);
    const quiet = limits.quietStart === limits.quietEnd ? "没有免打扰时段" : `免打扰 ${limits.quietStart}–${limits.quietEnd}`;
    return [
      watching.length ? `在照看的事：\n${watching.map(line).join("\n")}` : "在照看的事：还没有。",
      ...(untold.length ? [`有了结果、还没告诉对方的（可以说的时候再报，过时了就用 heartbeat_watch 了结）：\n${untold.map(line).join("\n")}`] : []),
      `打扰偏好：${quiet}，每天最多说 ${limits.dailyNotices} 次，两次至少隔 ${limits.cooldownMinutes} 分钟。` +
        (gate.open ? "现在可以说。" : `现在先不说：${gate.closed}。事情照常做，只有紧急的会马上转告，其他的会替你记着。`),
      ...(told.length
        ? [`最近告诉过对方的，没有新进展就不再说：\n${told.map((notice) => `- ${formatForModel(notice.sentAt, this.clock)} ${notice.topic}`).join("\n")}`]
        : []),
    ].join("\n\n");
  }
}
