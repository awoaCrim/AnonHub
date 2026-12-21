import { describe, expect, it } from "vitest";

import { partsFromElements } from "../src/kernel.js";
import { containsCredential, messageText } from "../src/memory/visibility.js";

const assetId = "0123456789abcdef0123456789abcdef";
// Shapes as read back from JSONL: plain objects, never live elements.
const persisted = [
  { type: "text", attrs: { content: "看这张图 " }, children: [] },
  { type: "img", attrs: { id: assetId }, children: [] },
  { type: "text", attrs: { content: " " }, children: [] },
  { type: "at", attrs: { id: "42", name: "小明" }, children: [] },
  { type: "text", attrs: { content: " 我长期偏好简洁中文回答" }, children: [] },
];
describe("evidence text from persisted parts", () => {
  it("renders text, image and mention nodes readably", () => {
    const text = messageText({ parts: partsFromElements(persisted) });
    expect(text).not.toContain("[object Object]");
    expect(text).toContain("看这张图");
    expect(text).toContain(`asset://${assetId}`);
    expect(text).toContain("小明");
    expect(text).toContain("我长期偏好简洁中文回答");
  });

  it("keeps plain strings and does not throw on malformed nodes", () => {
    expect(messageText({ parts: partsFromElements(["hello", { type: "text", attrs: { content: "world" }, children: [] }]) })).toBe("helloworld");
    expect(() => messageText({ parts: [{}, null] } as never)).not.toThrow();
  });

  it("still finds credentials inside structured text nodes", () => {
    expect(containsCredential(messageText({ parts: partsFromElements([{ type: "text", attrs: { content: "password=private-secret" }, children: [] }]) }))).toBe(
      true,
    );
  });
});
