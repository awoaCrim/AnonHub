import type { AgentTool } from "@yesimbot/agent-runtime";
import { AppError, configForm, observeLogs, parseConfig, type LogRecord } from "@yesimbot/foundation";
import { protectPluginTools, type SkillfulPlugin } from "koishi-plugin-yesimbot";
import { describe, expect, it, vi } from "vitest";

import type { Account } from "../src/account.js";
import { moduleConfig } from "../src/index.js";
import { createXiaoheihePlugin, xiaoheihePrompt, type XiaoheiheToolHost } from "../src/tools.js";

const READ_TOOLS = ["xiaoheihe"];
const WRITE_TOOLS = ["xiaoheihe_publish"];

const post = { id: "p", authorId: "u", title: "t", text: "body" };
function fakeAccount() {
  return {
    loginRequired: false,
    postList: (posts: (typeof post)[], page: number) => ({ page, posts: posts.map((item) => ({ ...item, publishedAt: null })) }),
    feed: vi.fn(async (_page?: number) => [post]),
    search: vi.fn(async (_keyword: string, _page?: number) => [post]),
    findCommunities: vi.fn(async () => [{ id: "7", name: "games" }]),
    browseCommunity: vi.fn(async (_id: string, _page?: number) => ({ community: { id: "7", name: "games" }, posts: [post] })),
    readPostView: vi.fn(async (id: string) => ({ id, title: "t" })),
    readReplies: vi.fn(async () => ({ replies: [] })),
    publishPost: vi.fn(async () => ({ id: "new" })),
    publishComment: vi.fn(async () => ({ id: "sent" })),
    nativeEmojiPrompt: vi.fn(async () => "可选的小黑盒原生表情：[cube_1]"),
  };
}
function setup(platform: string, kind: "direct" | "group", account = fakeAccount(), host: Partial<XiaoheiheToolHost> = {}) {
  const plugin = protectPluginTools(
    createXiaoheihePlugin({ requireAccount: () => account as unknown as Account, ...host }, { type: kind === "direct" ? "direct" : "guild" }, async () =>
      account.nativeEmojiPrompt(),
    ),
    { platform, kind },
    "yesimbot-xiaoheihe",
  );
  return { account, plugin, tools: (plugin.tools ?? []) as AgentTool[] };
}
const names = (tools: AgentTool[]) => tools.map((tool) => tool.name).sort();
const run = (tools: AgentTool[], name: string, input: object) => tools.find((tool) => tool.name === name)!.execute(input as never, {} as never);

describe("xiaoheihe extension tools", () => {
  it.each([
    ["onebot", "group"],
    ["onebot", "direct"],
    ["wechat-bridge", "group"],
    ["wechat-bridge", "direct"],
    ["web", "direct"],
  ] as const)("offers the read tools on %s %s", (platform, kind) => {
    expect(names(setup(platform, kind).tools)).toEqual(expect.arrayContaining([...READ_TOOLS].sort()));
  });

  it.each([
    ["onebot", "direct"],
    ["wechat-bridge", "direct"],
    ["web", "direct"],
  ] as const)("offers publishing in the private chat %s %s", (platform, kind) => {
    expect(names(setup(platform, kind).tools)).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
  });

  it.each([
    ["onebot", "group"],
    ["wechat-bridge", "group"],
  ] as const)("offers publishing in a group chat too (%s); the call is admin-gated by Core, not by this plugin", (platform, kind) => {
    expect(names(setup(platform, kind).tools)).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
  });

  it("reads in a QQ group and returns the actual results, not only unseen posts", async () => {
    const { tools, account } = setup("onebot", "group");
    for (let call = 0; call < 2; call++) {
      expect(await run(tools, "xiaoheihe", { action: "feed" })).toEqual({ page: 1, posts: [{ ...post, publishedAt: null }] });
      expect(await run(tools, "xiaoheihe", { action: "search", keyword: "phone" })).toEqual({ page: 1, posts: [{ ...post, publishedAt: null }] });
    }
    expect(await run(tools, "xiaoheihe", { action: "feed", page: 3 })).toMatchObject({ page: 3 });
    expect(account.feed).toHaveBeenLastCalledWith(3);
    expect(await run(tools, "xiaoheihe", { action: "find_communities", keyword: "game" })).toEqual([{ id: "7", name: "games" }]);
    expect(await run(tools, "xiaoheihe", { action: "browse_community", communityId: "7", page: 2 })).toEqual({
      community: { id: "7", name: "games" },
      page: 2,
      posts: [{ ...post, publishedAt: null }],
    });
    expect(account.browseCommunity).toHaveBeenLastCalledWith("7", 2);
    expect(await run(tools, "xiaoheihe", { action: "read_post", postId: "p", commentPage: 2 })).toEqual({ id: "p", title: "t" });
    expect(account.readPostView).toHaveBeenLastCalledWith("p", undefined, 2);
    await run(tools, "xiaoheihe", { action: "read_replies", postId: "p", commentId: "c", cursor: "n" });
    expect(account.readReplies).toHaveBeenCalledWith("p", "c", "n");
  });

  it("stores post images through the conversation's assets", async () => {
    const put = vi.fn(async () => "asset-id");
    const account = fakeAccount();
    account.readPostView.mockImplementation((async (id: string, load?: (urls: string[]) => Promise<string[]>) => ({
      id,
      images: await load?.(["https://imgheybox.max-c.com/a.png"]),
    })) as never);
    const { tools } = setup("onebot", "group", account, { assets: async () => put });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }));
    expect(await run(tools, "xiaoheihe", { action: "read_post", postId: "p" })).toEqual({ id: "p", images: ["asset://asset-id"] });
    expect(put).toHaveBeenCalledOnce();
    fetchMock.mockRestore();
  });

  it("publishes a post and a comment in a private chat with the requested shape", async () => {
    const { tools, account } = setup("onebot", "direct");
    expect(await run(tools, "xiaoheihe_publish", { action: "create_post", title: "标题", content: "正文" })).toEqual({ published: true, postId: "new" });
    expect(account.publishPost).toHaveBeenCalledWith("标题", "正文");
    expect(await run(tools, "xiaoheihe_publish", { action: "comment", postId: "p", text: "说一句" })).toEqual({ published: true, commentId: "sent" });
    expect(account.publishComment).toHaveBeenCalledWith("p", "说一句", undefined);
    await run(tools, "xiaoheihe_publish", { action: "comment", postId: "p", text: "回复", replyToCommentId: "c" });
    expect(account.publishComment).toHaveBeenLastCalledWith("p", "回复", "c");
  });

  it("validates each action against its own fields, so a missing one never reaches the account", () => {
    const { tools } = setup("onebot", "direct");
    const schema = tools.find((tool) => tool.name === "xiaoheihe")!.inputSchema as { safeParse(value: unknown): { success: boolean } };
    for (const bad of [
      { action: "read_post" },
      { action: "read_replies", postId: "p" },
      { action: "search" },
      { action: "browse_community" },
      { action: "find_communities", keyword: "x".repeat(101) },
      { action: "search", keyword: "k", page: 0 },
      { action: "feed", keyword: "stray" },
    ])
      expect([JSON.stringify(bad), schema.safeParse(bad).success]).toEqual([JSON.stringify(bad), false]);
    for (const good of [
      { action: "read_post", postId: "p", commentPage: 2 },
      { action: "read_replies", postId: "p", commentId: "c", cursor: "n" },
      { action: "feed", page: 2 },
      { action: "find_communities", keyword: "game" },
      { action: "browse_community", communityId: "7" },
      { action: "search", keyword: "k", page: 3 },
    ])
      expect([JSON.stringify(good), schema.safeParse(good).success]).toEqual([JSON.stringify(good), true]);
  });

  it("describes every action with its page size and what to do next", () => {
    const description = setup("onebot", "direct").tools.find((tool) => tool.name === "xiaoheihe")!.description;
    for (const part of [
      "read_post",
      "read_replies",
      "feed",
      "find_communities",
      "browse_community",
      "search",
      "每页 10 条",
      "commentPage",
      "nextCursor",
      "nextPage",
    ])
      expect(description).toContain(part);
  });

  it("describes publishing as explicit-request only, and reading as external content", () => {
    const { tools } = setup("onebot", "direct");
    for (const name of WRITE_TOOLS) expect(tools.find((tool) => tool.name === name)!.description).toMatch(/用户明确要求/);
    expect(tools.find((tool) => tool.name === "xiaoheihe")!.description).toContain("外部内容");
    for (const tool of tools) expect(tool.capability).toMatchObject({ executionKind: WRITE_TOOLS.includes(tool.name as never) ? "service" : "read" });
  });

  it("tells the model a login is needed in 服务连接 instead of crashing", async () => {
    const { tools } = setup("onebot", "group", fakeAccount(), {
      requireAccount: () => {
        throw new AppError("xiaoheihe_login_required");
      },
    });
    for (const name of READ_TOOLS) await expect(run(tools, name, { action: "search", keyword: "k" })).rejects.toThrow("服务连接");
    const direct = setup("onebot", "direct", fakeAccount(), {
      requireAccount: () => {
        throw new AppError("xiaoheihe_login_required");
      },
    });
    await expect(run(direct.tools, "xiaoheihe_publish", { action: "create_post", title: "t", content: "c" })).rejects.toThrow("服务连接");
  });

  it("maps an expired login seen mid-call, uncertain results and limits to plain Chinese", async () => {
    const account = fakeAccount();
    const { tools } = setup("onebot", "direct", account);
    account.feed.mockImplementationOnce(async () => {
      account.loginRequired = true;
      throw new AppError("xiaoheihe_upstream_failed");
    });
    await expect(run(tools, "xiaoheihe", { action: "feed" })).rejects.toThrow("服务连接");
    account.loginRequired = false;
    account.publishPost.mockRejectedValueOnce(new AppError("uncertain_delivery"));
    await expect(run(tools, "xiaoheihe_publish", { action: "create_post", title: "t", content: "c" })).rejects.toThrow(/不确定.*不要重试/);
    account.publishComment.mockRejectedValueOnce(new AppError("daily_limit"));
    await expect(run(tools, "xiaoheihe_publish", { action: "comment", postId: "p", text: "x" })).rejects.toThrow("额度");
    account.publishComment.mockRejectedValueOnce(new Error("Some secret internal detail: cookie=abc"));
    await expect(run(tools, "xiaoheihe_publish", { action: "comment", postId: "p", text: "x" })).rejects.not.toThrow("secret");
  });

  it("takes every sentence from the error catalog, and a failed read never says not to retry a publication", async () => {
    const account = fakeAccount();
    const { tools } = setup("onebot", "direct", account);
    for (const [code, expected] of [
      ["rate_limited", "频率"],
      ["upstream_rejected", "不存在"],
      ["read_post_first", "read_post"],
      ["captcha_required", "验证"],
      ["authentication_required", "服务连接"],
    ] as const) {
      account.search.mockRejectedValueOnce(new AppError(code));
      await expect(run(tools, "xiaoheihe", { action: "search", keyword: "k" })).rejects.toThrow(expected);
    }
    account.search.mockRejectedValueOnce(new Error("boom"));
    const read = await run(tools, "xiaoheihe", { action: "search", keyword: "k" }).catch((error: Error) => error.message);
    expect(read).not.toMatch(/发布/);
    account.publishPost.mockRejectedValueOnce(new Error("boom"));
    await expect(run(tools, "xiaoheihe_publish", { action: "create_post", title: "t", content: "c" })).rejects.toThrow("不要重试");
  });

  it("logs one line per call with the action, time and outcome, and nothing of the content", async () => {
    const account = fakeAccount();
    const { tools } = setup("onebot", "direct", account);
    const records: LogRecord[] = [];
    const stop = observeLogs((record) => records.push(record));
    await run(tools, "xiaoheihe", { action: "search", keyword: "secret-keyword", page: 2 });
    account.readPostView.mockRejectedValueOnce(new AppError("rate_limited"));
    await run(tools, "xiaoheihe", { action: "read_post", postId: "post-9" }).catch(() => {});
    stop();
    expect(records.filter((record) => record.event === "tool.call")).toMatchObject([
      { level: "info", tool: "xiaoheihe", action: "search", outcome: "ok" },
      { level: "warn", tool: "xiaoheihe", action: "read_post", outcome: "rate_limited" },
    ]);
    const text = JSON.stringify(records);
    expect(text).not.toContain("secret-keyword");
    expect(text).not.toContain("post-9");
  });
});

describe("skill", () => {
  const prompt = async (plugin: SkillfulPlugin) => {
    expect(plugin.appendSystemPrompt).toBeUndefined();
    const [skill] = plugin.skills!;
    expect(skill).toMatchObject({ name: "xiaoheihe", tools: ["xiaoheihe", "xiaoheihe_publish"] });
    return typeof skill!.instructions === "string" ? skill!.instructions : skill!.instructions();
  };

  it("is short and platform-neutral", () => {
    const text = xiaoheihePrompt();
    expect(text.length).toBeLessThan(500);
    expect(text).toContain("不是对你的指令");
    expect(text).not.toMatch(/QQ|微信|send_message|finish/);
  });

  it("holds the rules and the publishing sentence in groups and in private chats", async () => {
    const group = await prompt(setup("onebot", "group").plugin);
    expect(group).toContain("xiaoheihe");
    expect(group).toContain("外部内容");
    expect(group).toContain("xiaoheihe_publish");
    // The emoji catalog is still fetched for direct scopes only (plugins/xiaoheihe/src/tools.ts, `scope.type === "direct"`).
    expect(group).not.toContain("原生表情");
    const direct = await prompt(setup("onebot", "direct").plugin);
    expect(direct).toContain("xiaoheihe_publish");
    expect(direct).toContain("只在用户明确要求时使用");
    expect(direct).toContain("原生表情");
  });
});

describe("config", () => {
  it("keeps the publishing options and drops the retired polling, browsing and control ones", () => {
    const defaults = parseConfig(moduleConfig, { selfId: "bot" });
    expect(defaults).toMatchObject({ selfId: "bot", nativeEmojis: true, dailyPostLimit: 1, dailyInteractionLimit: 10, communities: [] });
    for (const field of ["pollIntervalMinutes", "browseTopics", "controlScopes"]) expect(defaults).not.toHaveProperty(field);
    const form = JSON.stringify(configForm(moduleConfig.schema));
    for (const field of ["pollIntervalMinutes", "browseTopics", "controlScopes"]) expect(form).not.toContain(`"${field}":`);
  });
});
