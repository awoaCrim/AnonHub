import { describe, expect, it } from "vitest";

import {
  directChannelId,
  displayChannelId,
  isOwnerChat,
  isRetiredPlatform,
  oneBotArgs,
  platformLabel,
  platformOfAdapter,
  PLATFORMS,
  replyChannelId,
  supportsHeartbeat,
  webChatClient,
} from "../src/platforms.js";

describe("web chat client", () => {
  it("tells the Android app, the desktop app and a browser apart by user agent", () => {
    expect(webChatClient("Mozilla/5.0 (Linux; Android 15; wv) Chrome/140.0 Mobile Safari/537.36 YesImBotApp/1.3")).toBe("android");
    expect(webChatClient("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AnonHub/0.1.14 Chrome/140.0 Electron/45.4.1 Safari/537.36")).toBe("desktop");
    expect(webChatClient("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1")).toBe("browser");
    expect(webChatClient(undefined)).toBe("browser");
  });
});

describe("platform registry", () => {
  it("lists each platform once with its adapter", () => {
    expect(new Set(PLATFORMS.map((item) => item.id)).size).toBe(PLATFORMS.length);
    expect(platformOfAdapter("adapter-onebot")?.id).toBe("onebot");
    expect(platformOfAdapter("adapter-wechat-bridge")).toBeUndefined();
    expect(platformOfAdapter("yesimbot-memorizer")).toBeUndefined();
  });

  it("lists the chat platforms and no longer treats Xiaoheihe or WeChat as one", () => {
    expect(PLATFORMS.map((item) => item.id)).toEqual(["onebot", "web"]);
    expect(platformLabel("web")).toBe("网页");
    expect(isRetiredPlatform("xiaoheihe")).toBe(true);
    expect(isRetiredPlatform("wechat-bridge")).toBe(true);
    expect(isRetiredPlatform("onebot")).toBe(false);
    expect(isRetiredPlatform("constructor")).toBe(false);
    expect(platformLabel("xiaoheihe")).toBe("小黑盒（旧记录）");
    expect(platformLabel("wechat-bridge")).toBe("微信（旧记录）");
    expect(platformLabel("discord")).toBe("discord");
  });

  it("formats direct channel IDs per platform", () => {
    expect(directChannelId("onebot", "10001")).toBe("private:10001");
    expect(directChannelId("discord", "u1")).toBe("u1");
    expect(displayChannelId("onebot", "private:10001")).toBe("10001");
    expect(displayChannelId("discord", "private:x")).toBe("private:x");
  });

  // What modules ask of a platform is declared here (spec 09 rule 5), never decided by comparing its ID.
  it("takes the group prefix the model may write off a reply's channel, on the platform that has one", () => {
    expect(replyChannelId("onebot", "group:300")).toBe("300");
    expect(replyChannelId("onebot", "300")).toBe("300");
    expect(replyChannelId("discord", "group:300")).toBe("group:300");
    expect(replyChannelId(undefined, "group:300")).toBe("group:300");
  });

  it("knows the owner's own chat and where schedules may run heartbeats", () => {
    expect(isOwnerChat("web", "direct")).toBe(true);
    expect(isOwnerChat("web", "guild")).toBe(false);
    expect(isOwnerChat("onebot", "direct")).toBe(false);
    expect(
      ["onebot:guild", "onebot:direct", "web:direct", "web:guild", "discord:direct"].filter((chat) =>
        supportsHeartbeat(...(chat.split(":") as [string, string])),
      ),
    ).toEqual(["onebot:guild", "onebot:direct", "web:direct"]);
  });

  it("converts OneBot IDs as adapter-onebot did: numbers below 2³², never for guild actions", () => {
    expect(oneBotArgs("set_group_ban", { group_id: "300", user_id: 200, duration: 60 })).toEqual({ group_id: 300, user_id: 200, duration: 60 });
    expect(oneBotArgs("get_forward_msg", { message_id: "7437000000000000001" })).toEqual({ message_id: "7437000000000000001" });
    expect(oneBotArgs("get_guild_msg", { message_id: "12" })).toEqual({ message_id: "12" });
    expect(oneBotArgs("get_image", { file: "12" })).toEqual({ file: "12" });
  });
});
