import { expect, it } from "vitest";

import { historyReturnTo } from "../web/src/lib/history-navigation";

it("accepts current and previous history lists as detail return targets", () => {
  const qq = { aliases: ["/conversations"] };
  expect(historyReturnTo("/history?q=1", "/history", qq)).toBe("/history?q=1");
  // Old links redirect to the current list, so they remain a safe return target.
  expect(historyReturnTo("/conversations?page=2", "/history", qq)).toBe("/conversations?page=2");
  for (const unsafe of ["/xiaoheihe?q=1", "//evil.example/history", "/history/abc", "/history?x=1#bad", "/historyx", ["/history"]])
    expect(historyReturnTo(unsafe, "/history", qq)).toBe("/history");

  const xiaoheihe = { aliases: ["/xiaoheihe"], query: { platform: "xiaoheihe" } };
  expect(historyReturnTo(undefined, "/history", xiaoheihe)).toBe("/history?platform=xiaoheihe");
  expect(historyReturnTo("/conversations", "/history", xiaoheihe)).toBe("/history?platform=xiaoheihe");
  expect(historyReturnTo("/xiaoheihe?source=3", "/history", xiaoheihe)).toBe("/xiaoheihe?source=3");
});
