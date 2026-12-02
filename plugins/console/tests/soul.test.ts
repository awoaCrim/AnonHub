import { blankRoleCardText } from "@yesimbot/contracts/role-cards";
import { parseSoul, soulOf } from "@yesimbot/contracts/role-cards";
import { expect, it } from "vitest";

it("shows a role card as one file and reads the edited file back into the same boxes", () => {
  const card = {
    ...blankRoleCardText("爱音"),
    identity: "高中生。\n\n## 细节\n弹吉他。",
    speech: "轻快",
    examples: "对方：在吗？\n爱音：在！",
    reminder: "短一点",
  };
  const text = soulOf(card);
  expect(text.startsWith("# 身份\n高中生。")).toBe(true);
  expect(text).toContain("# 外貌\n\n# 性格");
  const { name: _name, nickname: _nickname, ...boxes } = card;
  expect(parseSoul(text)).toEqual(boxes);
  expect(soulOf({ ...card, ...parseSoul(text) })).toBe(text);
});

it("keeps text before the first heading and other headings, and empties a removed box", () => {
  const boxes = parseSoul("开头没有标题\n# 自己加的标题\n内容\n\n# 性格\n开朗");
  expect(boxes.identity).toBe("开头没有标题\n# 自己加的标题\n内容");
  expect(boxes.personality).toBe("开朗");
  expect(boxes.reminder).toBe("");
});
