import { systemClock } from "@yesimbot/foundation";

/** The clock whose time zone (the `timeZone` setting) every time a model or a person reads is written in: pass it to `formatForModel`. */
export const DISPLAY_CLOCK = systemClock();
