import type { PartElement } from "@yesimbot/contracts/parts";

import { CHANNEL_TYPE, isMessage, type Event, type Message } from "./index.js";
import { partView } from "./parts.js";

/** Whether a message @s the bot itself; what a quote inside it says, and @全体 or @在线, do not count. */
export function mentionsBot(input: Message): boolean {
  return input.data.parts.some((part) => mentions(partView(part), input.data.selfId));
}

/** Whether a message quotes one the bot sent. */
export function quotesBot(input: Message): boolean {
  return input.data.quote?.author?.id === input.data.selfId;
}

/** Whether an input is meant for the bot by its form: any event or private message, and in a group an @ or a quote of it. */
export function addressesBot(input: Message | Event): boolean {
  return !isMessage(input) || input.data.channel.type === CHANNEL_TYPE.direct || mentionsBot(input) || quotesBot(input);
}

function mentions(element: PartElement, selfId: string): boolean {
  if (element.type === "quote" || element.type === "reply") return false;
  if (element.type === "at" && element.attrs.type !== "all" && element.attrs.type !== "here" && String(element.attrs.id ?? "") === selfId) return true;
  return element.children.some((child) => mentions(partView(child), selfId));
}
