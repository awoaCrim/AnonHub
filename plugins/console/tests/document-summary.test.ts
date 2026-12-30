import { expect, it } from "vitest";

import { documentPreview } from "../web/src/lib/document-summary";

it("shows the words of a Markdown text without its signs", () => {
  expect(documentPreview("## 结论\n- **面板**已*修好*，~~旧的~~见 [说明](https://example.com/a) 和 `log`")).toBe("结论 面板已修好，旧的见 说明 和 log");
});

it("leaves signs alone that mark nothing up", () => {
  expect(documentPreview("2*3*4 = 24，a * b * c，数组[0] (第一项)")).toBe("2*3*4 = 24，a * b * c，数组[0] (第一项)");
});
