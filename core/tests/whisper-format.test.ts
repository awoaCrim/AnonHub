import { partsFromElements } from "@yesimbot/contracts/parts";
import { describe, expect, it } from "vitest";

import { createMessage, formatCurrentInput, formatInput, WHISPER_SENDER, type MessageRecord } from "../src/messages/index.js";
import { h } from "./helpers/index.js";

const record = (extra: Partial<MessageRecord> = {}): MessageRecord => ({
  platform: "onebot",
  selfId: "bot",
  channel: { id: "room", type: 0 },
  user: { id: "owner", name: "主人" },
  timestamp: Date.UTC(2026, 10, 7, 12),
  messageId: "whisper-1",
  parts: partsFromElements([h.text("少说点游戏的事")]),
  ...extra,
});

describe("private word rendering", () => {
  it("tells the model the account holder said it privately, in history and as the current input", () => {
    const whisper = createMessage(record({ whisper: true }));
    const history = formatInput(whisper).content as string;
    expect(history).toContain(`sender=${JSON.stringify(WHISPER_SENDER)}`);
    expect(history).toContain("少说点游戏的事");
    expect(formatCurrentInput(whisper).content as string).toContain(WHISPER_SENDER);
  });

  it("names the app a web chat message was written from", () => {
    const desktop = createMessage(record({ platform: "web", client: "desktop" }));
    expect(formatInput(desktop).content as string).toContain(`sender=${JSON.stringify("主人 (owner)")} client="桌面客户端" id=`);
    expect(formatInput(createMessage(record())).content as string).not.toContain("client=");
  });

  it("names the computer a desktop app message was written on", () => {
    const computer = { id: "6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f", name: "书房电脑" };
    const desktop = createMessage(record({ platform: "web", client: "desktop", computer }));
    expect(formatInput(desktop).content as string).toContain(`client="桌面客户端" computer="书房电脑" computerId="${computer.id}" id=`);
  });

  it("leaves an ordinary message with the same user untouched", () => {
    const ordinary = createMessage(record());
    expect(formatInput(ordinary).content as string).toContain(`sender=${JSON.stringify("主人 (owner)")}`);
  });
});
