import { formatForModel, minuteOfDay, type Clock } from "@yesimbot/foundation";

export const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

const DAY_MINUTES = 24 * 60;

/** When and how often heartbeats may speak up; quiet hours that start when they end are none. */
export interface HeartbeatLimits {
  /** "HH:MM" in the configured time zone. */
  readonly quietStart: string;
  readonly quietEnd: string;
  readonly dailyNotices: number;
  readonly cooldownMinutes: number;
}

/** What was told so far: how often today, and when last. */
export interface NoticeCount {
  readonly today: number;
  readonly last?: number;
}

/** `closed`: why an ordinary finding is kept back now, in the words the heartbeat reads. */
export type Gate = { readonly open: true } | { readonly open: false; readonly closed: string };

/** When the quiet hours now running end; undefined outside them. */
export function quietUntil(limits: HeartbeatLimits, clock: Clock): number | undefined {
  const start = minutes(limits.quietStart);
  const end = minutes(limits.quietEnd);
  const at = clock.now();
  const now = minuteOfDay(at, clock);
  if (start === end || !(start < end ? now >= start && now < end : now >= start || now < end)) return undefined;
  return (Math.floor(at / 60_000) + ((end - now + DAY_MINUTES) % DAY_MINUTES)) * 60_000;
}

export function noticeGate(limits: HeartbeatLimits, count: NoticeCount, clock: Clock): Gate {
  const quiet = quietUntil(limits, clock);
  if (quiet !== undefined) return { open: false, closed: `免打扰到 ${formatForModel(quiet, clock)}` };
  if (count.today >= limits.dailyNotices) return { open: false, closed: `今天的 ${limits.dailyNotices} 次已经说完` };
  const ready = count.last === undefined ? 0 : count.last + limits.cooldownMinutes * 60_000;
  if (ready > clock.now()) return { open: false, closed: `刚说过一次，${formatForModel(ready, clock)} 以后再说` };
  return { open: true };
}

function minutes(time: string): number {
  const [hour, minute] = time.split(":");
  return Number(hour) * 60 + Number(minute);
}
