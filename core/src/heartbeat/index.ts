import { formatForModel, type Clock } from "@yesimbot/foundation";

import { renderPins } from "../pins/render.js";
import { PinStore, type Pin } from "../pins/store.js";
import { noticeGate, quietUntil, type Gate, type HeartbeatLimits } from "./gate.js";
import { HeartbeatStore, type HeartbeatPreferences, type SettledFinding } from "./store.js";

/** How many of the latest settled findings a heartbeat reads; repeats are checked against all of them. */
const LISTED_NOTICES = 30;

/** One matter a heartbeat wants told: its name, the same from round to round, what to say, and whether waiting would do harm. */
export interface HeartbeatNotice {
  readonly topic: string;
  readonly text: string;
  readonly urgent: boolean;
}

/** One conversation's gate, for the run that has something to tell. */
export interface NoticeGate {
  /** What the conversation's bot last heard of this matter. */
  last(topic: string): SettledFinding | undefined;
  /** Whether it is told now; one that is not is kept for a later heartbeat. */
  admit(notice: HeartbeatNotice): boolean;
}

export type { HeartbeatLimits } from "./gate.js";
export type { HeartbeatPreferences, SettledFinding } from "./store.js";

/**
 * What decides when heartbeats run and speak, without a model: quiet hours, how often a day and how far apart, what was
 * already told, and the pinned list they work from. Conversations are named by `channelStorageDirectory`.
 */
export class Heartbeats {
  private readonly store: HeartbeatStore;
  private readonly pins: PinStore;

  public constructor(
    private settings: HeartbeatLimits,
    private readonly clock: Clock,
  ) {
    this.store = new HeartbeatStore(clock);
    this.pins = new PinStore(clock);
  }

  public reconfigure(settings: HeartbeatLimits): void {
    this.settings = settings;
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

  /** What the conversation's heartbeats look after. */
  public watched(channel: string): Pin[] {
    return this.pins.list(channel).filter((item) => item.kind !== "rule");
  }

  public notices(channel: string): NoticeGate {
    return {
      last: (topic) => this.store.last(channel, topic),
      admit: (notice) => {
        if (notice.urgent || this.gate(channel).open) return true;
        this.keep(channel, [notice]);
        return false;
      },
    };
  }

  /** Findings that did not reach the conversation's bot wait for a later heartbeat. */
  public keep(channel: string, notices: readonly HeartbeatNotice[]): void {
    for (const { topic, text } of notices) this.pins.keepUntold(channel, topic, text);
  }

  /** The conversation's bot heard of them: told, or judged not worth telling; either way they no longer wait. */
  public settled(channel: string, notices: readonly HeartbeatNotice[], told: boolean): void {
    for (const { topic } of notices) this.pins.dropUntold(channel, topic);
    this.store.settle(channel, notices, told);
  }

  /** The conversation's bot spoke in a heartbeat of its own. */
  public spoke(channel: string): void {
    this.store.settle(channel, undefined, true);
  }

  /**
   * What a heartbeat reads first: the pinned list, what it may say now and what is settled already. `pinned`: the list is
   * in front of it anyway (it runs in the conversation), so only what is still to be told is named here.
   */
  public summary(channel: string, pinned = false): string {
    const items = this.pins.list(channel);
    const limits = this.limits(channel);
    const gate = this.gate(channel);
    const settled = this.store.recent(channel, LISTED_NOTICES);
    const quiet = limits.quietStart === limits.quietEnd ? "没有免打扰时段" : `免打扰 ${limits.quietStart}–${limits.quietEnd}`;
    return [
      ...(items.some((item) => item.kind === "todo") ? [] : ["清单里还没有要照看的事。"]),
      ...renderPins(items, pinned ? ["untold"] : ["todo", "rule", "untold"], this.clock),
      `打扰偏好：${quiet}，每天最多说 ${limits.dailyNotices} 次，两次至少隔 ${limits.cooldownMinutes} 分钟。` +
        (gate.open ? "现在可以说。" : `现在先不说：${gate.closed}。事情照常做，做完就交报告，不要等到那时：紧急的会马上转告，其他的会替你记着。`),
      ...(settled.length ? [`最近已经有了交代的事，情况没变就不再提：\n${settled.map((finding) => this.line(finding)).join("\n")}`] : []),
    ].join("\n\n");
  }

  private line({ topic, text, told, at }: SettledFinding): string {
    return `- ${formatForModel(at, this.clock)} 「${topic}」${told ? "已告诉对方" : "主对话看过，决定不说"}：${text}`;
  }
}
