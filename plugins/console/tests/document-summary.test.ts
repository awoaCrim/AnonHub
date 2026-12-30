import { expect, it } from "vitest";

import { documentPreview, documentTitle, firstLine } from "../web/src/lib/document-summary";

it("shows the words of a Markdown text without its signs", () => {
  expect(documentPreview("## 结论\n- **面板**已*修好*，~~旧的~~见 [说明](https://example.com/a) 和 `log`")).toBe("结论 面板已修好，旧的见 说明 和 log");
});

it("leaves signs alone that mark nothing up", () => {
  expect(documentPreview("2*3*4 = 24，a * b * c，数组[0] (第一项)")).toBe("2*3*4 = 24，a * b * c，数组[0] (第一项)");
});

it("keeps names with underscores and code as written, and drops a code block's fences", () => {
  expect(documentPreview("改 foo__bar 和 `__init__`，__重点__是 `a**b`")).toBe("改 foo__bar 和 __init__，重点是 a**b");
  expect(documentPreview("示例：\n```ts\nconst a = 1;\n```\n完")).toBe("示例： const a = 1; 完");
});

it("takes the first line with words, and cuts a title between characters, never inside an emoji", () => {
  expect(firstLine("```\n\n看 [这份很长的说明](https://example.com/a/very/long/path)\n下一行")).toBe("看 这份很长的说明");
  expect(documentTitle("👨‍👩‍👧‍👦".repeat(30))).toBe(`${"👨‍👩‍👧‍👦".repeat(28)}…`);
});
