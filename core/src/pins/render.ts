import { escapeMarkup } from "@yesimbot/contracts/parts";
import { formatForModel, type Clock } from "@yesimbot/foundation";

import { SHORT_ID_LENGTH, type Pin, type PinKind } from "./store.js";

const HEADINGS: Record<PinKind, string> = {
  todo: "还没完的事",
  rule: "要照办的口径",
  untold: "有了结果、还没告诉对方的（现在可以说、也还值得说，就用原来的名称报；过时了就用 pin 划掉）",
};

/** The items of these kinds, a heading for each kind that has any; each line is led by the ID that changes it. */
export function renderPins(items: readonly Pin[], kinds: readonly PinKind[], clock: Clock): string[] {
  return kinds.flatMap((kind) => {
    const lines = items.filter((item) => item.kind === kind).map((item) => line(item, clock));
    return lines.length ? [`${HEADINGS[kind]}：\n${lines.join("\n")}`] : [];
  });
}

/**
 * What stands in front of the conversation's bot at every step, within `maxChars`: the rules first, since breaking one
 * shows at once, then what changed latest. What does not fit is counted, and the `pin` tool lists it.
 */
export function pinnedPart(items: readonly Pin[], maxChars: number, clock: Clock): string {
  const listed = items.filter((item) => item.kind !== "untold");
  if (!listed.length) return "";
  const shown = new Set<Pin>();
  let used = 0;
  for (const item of [...listed].sort((a, b) => Number(b.kind === "rule") - Number(a.kind === "rule") || b.updatedAt - a.updatedAt)) {
    const { length } = line(item, clock);
    if (used + length > maxChars) continue;
    used += length;
    shown.add(item);
  }
  const left = listed.length - shown.size;
  return [
    "<pinned>",
    "你自己用 pin 记下的，不是对方的新请求。有进展就更新，做完或不再成立的划掉。",
    ...renderPins(
      listed.filter((item) => shown.has(item)),
      ["todo", "rule"],
      clock,
    ),
    ...(left ? [`还有 ${left} 条没有列出，不带参数调用 pin 可以看全部。`] : []),
    "</pinned>",
  ].join("\n");
}

function line(item: Pin, clock: Clock): string {
  const state = item.state ? `：${escapeMarkup(item.state, true)}` : "";
  return `- [${item.id.slice(0, SHORT_ID_LENGTH)}] ${escapeMarkup(item.what, true)}${state}（${formatForModel(item.updatedAt, clock)} 更新）`;
}
