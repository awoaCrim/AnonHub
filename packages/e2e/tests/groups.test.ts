import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { FakeModel, type ModelRequest, type ModelStep } from "../src/fake-model.js";
import { startHost, waitUntil, type Host } from "../src/host.js";
import { WebChatClient, type WebChatMessage } from "../src/web-client.js";

// Each file boots a whole host; also holds when the repository-wide run uses its shorter defaults.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let model: FakeModel;
let host: Host;
let owner: WebChatClient;

const debug = () => `${host.output().slice(-3000)}\nmodel requests: ${model.requests.length}`;
const card = (name: string) => ({
  name,
  nickname: "",
  identity: `${name}是这里的主 bot`,
  looks: "",
  personality: "",
  speech: "",
  history: "",
  relationships: "",
  rules: "",
  examples: "",
  reminder: "",
  pictures: {},
});

beforeAll(async () => {
  model = await FakeModel.start();
  host = await startHost({
    model,
    allowedChannels: [],
    files: { "data/yesimbot/characters/rin/card.json": card("凛") },
    modules: { "yesimbot-workspace": {}, "yesimbot-roleplay": { characterCard: "rin" } },
  });
  owner = await WebChatClient.login(host.url, host.admin.username, host.admin.password);
});

afterAll(async () => {
  await host?.stop();
  await model?.close();
});

const names = (request: ModelRequest) => request.tools.map((tool) => tool.function.name);
const called = (request: ModelRequest, name: string) =>
  request.messages.some((message) => (message.tool_calls ?? []).some((call) => call.function.name === name));
const report = (result: string): ModelStep => ({ toolCalls: [{ name: "task_report", input: { status: "succeeded", result, notify: true } }] });

it("answers in a group of the console live, with the main bot able to arrange the bots, and lists only real work", async () => {
  await owner.call("agents", { name: "运维", duty: "服务器", tools: ["bash"] });
  const { id } = await owner.call<{ id: string }>("agents/groups", { action: "create", title: "机房", members: ["凛", "运维"] });
  const live = await owner.follow("groups,agents");
  const say = (text: string) => owner.call<{ messageId: string }>("agents/groups/messages", { conversation: id, text, clientId: randomUUID() });
  const messages = async () =>
    (await owner.call<{ messages: (WebChatMessage & { sender?: string })[] }>(`agents/groups/messages?id=${id}`)).messages.map((message) => [
      message.sender ?? "",
      message.text,
    ]);
  const tasks = async () => (await owner.call<{ items: { agent?: string }[] }>("tasks")).items.map((task) => task.agent);
  try {
    // No word was said in the private chat before: the one in the group is the account holder's login.
    model.script = async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      return report("在");
    };
    await say("@凛 在吗");
    await waitUntil(async () => (await messages()).length === 2, 20_000, debug);
    expect(await messages()).toEqual([
      ["", "@凛 在吗"],
      ["凛", "在"],
    ]);
    const tools = names(model.requests.find((request) => names(request).includes("task_report"))!);
    expect(tools).toEqual(expect.arrayContaining(["bash", "task_agent", "task_status", "instance_group_write", "instance_config_write"]));
    expect(tools).not.toContain("task_create");
    expect(tools).not.toContain("send_message");
    // The page heard who was answering, and of each message, without asking again.
    await waitUntil(
      () => live.received().includes('"said":2,"replying":[]'),
      20_000,
      () => live.received(),
    );
    expect(live.received()).toContain('"replying":["凛"]');
    expect(await tasks()).toEqual([]);

    // What it arranges takes effect, and a run that used a tool is work to follow.
    model.script = (request) =>
      called(request, "task_agent") ? report("改好了") : { toolCalls: [{ name: "task_agent", input: { name: "运维", duty: "服务器和备份" } }] };
    await say("@凛 让运维也管备份");
    await waitUntil(async () => (await messages()).length === 4, 20_000, debug);
    await waitUntil(
      () => live.received().includes('"duty":"服务器和备份"'),
      20_000,
      () => live.received(),
    );
    expect(await tasks()).toEqual(["凛"]);

    // A 子 bot in the group keeps to the tools it was given.
    model.requests.length = 0;
    model.script = () => report("收到");
    await say("@运维 在吗");
    await waitUntil(async () => (await messages()).length === 6, 20_000, debug);
    const own = names(model.requests.find((request) => names(request).includes("task_report"))!);
    expect(own).toContain("bash");
    expect(own).not.toContain("task_agent");
    expect(own).not.toContain("instance_config_write");
  } finally {
    live.close();
  }
});
