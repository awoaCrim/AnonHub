import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { callThenReport, FakeModel, replyOnce, type ModelRequest } from "../src/fake-model.js";
import { startHost, waitUntil, type Host } from "../src/host.js";
import { WebChatClient } from "../src/web-client.js";

let model: FakeModel;
let host: Host;
let owner: WebChatClient;

// Each file boots a whole host; also holds when the repository-wide run uses its shorter defaults.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const debug = () => `${host.output().slice(-3000)}\nmodel requests: ${model.requests.length}`;

beforeAll(async () => {
  model = await FakeModel.start();
  // The web chat needs no allow rule: only the logged-in owner can reach it.
  host = await startHost({ model, allowedChannels: [] });
  owner = await WebChatClient.login(host.url, host.admin.username, host.admin.password);
});

afterAll(async () => {
  await host?.stop();
  await model?.close();
});

// A message sent while the previous turn still finishes joins that turn; each scenario starts a turn of its own.
beforeEach(async () => {
  await waitUntil(() => owner.idle(), 20_000, debug);
  model.requests.length = 0;
});

describe("web chat in the console", () => {
  it("shows the owner's message and then the model's reply", async () => {
    model.script = replyOnce("网页这边收到了");
    const id = await owner.send("网页里的第一句话");
    await waitUntil(async () => (await owner.botMessages()).length > 0, 20_000, debug);
    const messages = await owner.messages();
    expect(messages.find((message) => message.id === id)).toMatchObject({ role: "user", text: "网页里的第一句话", status: "sent" });
    expect(messages.filter((message) => message.role === "bot").map((message) => message.text)).toEqual(["网页这边收到了"]);
    expect(model.turns()[0]!.prompt).toContain("网页里的第一句话");
  });

  it("keeps the conversation across turns", async () => {
    model.script = replyOnce("第二句的回复");
    await owner.send("网页里的第二句话");
    await waitUntil(async () => (await owner.botMessages()).length === 2, 20_000, debug);
    const prompt = model.turns()[0]!.prompt;
    expect(prompt).toContain("网页里的第一句话");
    expect(prompt).toContain("网页这边收到了");
    expect(prompt).toContain("网页里的第二句话");
  });

  it("lists the instance-admin skill and offers its tools once the model has read it", async () => {
    model.script = callThenReport("read", () => ({ uri: "skill://instance-admin/SKILL.md" }));
    await owner.send("看看实例的设置");
    await waitUntil(async () => (await owner.botMessages()).some((message) => message.text.includes("moderationGroups")), 20_000, debug);
    const turn = model.turns().filter((request) => request.prompt.includes("[CURRENT_MESSAGE]\\n看看实例的设置"));
    const tools = (request: ModelRequest) => request.tools.map((tool) => tool.function.name);
    expect(turn[0]!.prompt).toContain("instance-admin：");
    expect(tools(turn[0]!)).not.toContain("instance_config_write");
    expect(tools(turn.at(-1)!)).toContain("instance_config_write");
  });

  it("reads the skill for the model when it calls a skill's tool first, then lets the call through", async () => {
    const before = (await owner.botMessages()).length;
    model.script = callThenReport("list_conversations", () => ({}));
    await owner.send("列一下各个会话");
    await waitUntil(async () => (await owner.botMessages()).length > before, 20_000, debug);
    const turn = model.turns().filter((request) => request.prompt.includes("[CURRENT_MESSAGE]\\n列一下各个会话"));
    const tools = (request: ModelRequest) => request.tools.map((tool) => tool.function.name);
    const calls = turn.at(-1)!.messages.flatMap((message) => (message.tool_calls ?? []).map((call) => call.function.name));
    // The first call became the read of the skill; the model called again once the tool was offered.
    expect(tools(turn[0]!)).not.toContain("list_conversations");
    expect(calls).toEqual(expect.arrayContaining(["read", "list_conversations"]));
    expect(tools(turn.at(-1)!)).toContain("list_conversations");
    expect((await owner.botMessages()).at(-1)!.text).toContain('"conversations"');
  });

  it("says why the bot did not reply when the model service fails, until it replies again", async () => {
    model.script = () => {
      throw new Error("model service down");
    };
    await owner.send("模型挂了也要告诉我");
    await waitUntil(async () => (await owner.failure()) !== undefined, 30_000, debug);
    expect(await owner.failure()).toBe("模型服务暂时不可用。");
    model.script = replyOnce("恢复了");
    await owner.send("现在呢");
    await waitUntil(async () => (await owner.botMessages()).some((message) => message.text === "恢复了"), 20_000, debug);
    expect(await owner.failure()).toBeUndefined();
  });

  it("refuses a send without the owner's session", async () => {
    expect(await WebChatClient.anonymousSend(host.url, "陌生人")).toBe(401);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(model.requests.filter((request) => request.prompt.includes("陌生人"))).toEqual([]);
  });
});
