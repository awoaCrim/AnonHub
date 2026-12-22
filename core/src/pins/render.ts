import { escapeMarkup } from "@yesimbot/contracts/parts";
import { formatForModel, type Clock } from "@yesimbot/foundation";

import { SHORT_ID_LENGTH, type Pin, type PinKind } from "./store.js";

const HEADINGS: Record<PinKind, string> = {
  todo: "还没完的事",
  rule: "要照办的口径",
  untold: "有了结果、还没告诉对方的（可以说的时候再报，过时了就用 pin 划掉）",
};

/** The items of these kinds, a heading for each kind that has any; each line is led by the ID that changes it. */
export function renderPins(items: readonly Pin[], kinds: readonly PinKind[], clock: Clock): string[] {
  return kinds.flatMap((kind) => {
    const lines = items.filter((item) => item.kind === kind).map((item) => line(item, clock));
    return lines.length ? [`${HEADINGS[kind]}：\n${lines.join("\n")}`] : [];
  });
}

/** What stands in front of the conversation's bot at every step. */
export function pinnedPart(items: readonly Pin[], clock: Clock): string {
  const parts = renderPins(items, ["todo", "rule"], clock);
  if (!parts.length) return "";
  return ["<pinned>", "你自己用 pin 记下的，不是对方的新请求。有进展就更新，做完或不再成立的划掉。", ...parts, "</pinned>"].join("\n");
}

function line(item: Pin, clock: Clock): string {
  const state = item.state ? `：${escapeMarkup(item.state, true)}` : "";
  return `- [${item.id.slice(0, SHORT_ID_LENGTH)}] ${escapeMarkup(item.what, true)}${state}（${formatForModel(item.updatedAt, clock)} 更新）`;
}
