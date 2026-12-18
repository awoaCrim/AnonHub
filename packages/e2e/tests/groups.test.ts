import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { calledTool, callableTools, FakeModel, type ModelRequest, type ModelStep } from "../src/fake-model.js";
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

const names = callableTools;
const called = calledTool;
const report = (result: string): ModelStep => ({ toolCalls: [{ name: "task_report", input: { status: "succeeded", result, notify: true } }] });
const say = (text: string): ModelStep => ({ toolCalls: [{ name: "send_message", input: { messages: [text] } }] });
const finish: ModelStep = { toolCalls: [{ name: "finish", input: {} }] };
/** Says it once, then ends the turn. */
const once = (request: ModelRequest, text: string) => {
  const sent = request.messages.some((message) =>
    (message.tool_calls ?? []).some((call) => call.function.name === "send_message" && call.function.arguments.includes(text)),
  );
  return sent ? finish : say(text);
};
const main = (request: ModelRequest) => names(request).includes("send_message");

it("has the main bot in a group as it is in the private chat, live, handing work to the members with @", async () => {
  await owner.call("agents", { name: "运维", duty: "服务器", tools: ["bash"] });
  const { id } = await owner.call<{ id: string }>("agents/groups", { action: "create", title: "机房", members: ["运维"] });
  const live = await owner.follow("groups,agents");
  const speak = (text: string) => owner.call<{ messageId: string }>("agents/groups/messages", { conversation: id, text, clientId: randomUUID() });
  const messages = async () =>
    (await owner.call<{ messages: (WebChatMessage & { sender?: string })[] }>(`agents/groups/messages?id=${id}`)).messages.map((message) => [
      message.sender ?? "",
      message.text,
    ]);
  const tasks = async () => (await owner.call<{ items: { agent?: string; title?: string }[] }>("tasks")).items.map((task) => [task.agent, task.title]);
  try {
    // No word was said in the private chat before: the one in the group is the account holder's login.
    model.script = async (request) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      return once(request, "在");
    };
    await speak("@凛 在吗");
    await waitUntil(async () => (await messages()).length === 2, 20_000, debug);
    expect(await messages()).toEqual([
      ["", "@凛 在吗"],
      ["凛", "在"],
    ]);
    const request = model.requests.find(main)!;
    expect(names(request)).toEqual(expect.arrayContaining(["send_message", "task_create", "task_agent", "task_status", "group_whisper", "group_history"]));
    expect(names(request)).not.toContain("task_report");
    expect(JSON.stringify(request.messages)).toContain("群聊「机房」");
    // The page heard who was answering, and of each message, without asking again.
    await waitUntil(
      () => live.received().includes('"said":2,"replying":[]'),
      20_000,
      () => live.received(),
    );
    expect(live.received()).toContain('"replying":["凛"]');
    expect(await tasks()).toEqual([]);

    // It arranges the bots, hands work over with @, and hears the result.
    model.requests.length = 0;
    model.script = (next) => {
      if (!main(next))
        return called(next, "bash") ? report("@凛 磁盘还剩一半") : { toolCalls: [{ name: "bash", input: { command: "true", description: "看磁盘" } }] };
      if (JSON.stringify(next.messages).includes("磁盘还剩一半")) return once(next, "结论：够用");
      if (!called(next, "task_agent")) return { toolCalls: [{ name: "task_agent", input: { name: "运维", duty: "服务器和备份" } }] };
      return once(next, "@运维 看一下磁盘");
    };
    await speak("@凛 让运维也管备份，再看下磁盘");
    await waitUntil(async () => (await messages()).length === 6, 30_000, debug);
    expect((await messages()).slice(3)).toEqual([
      ["凛", "@运维 看一下磁盘"],
      ["运维", "@凛 磁盘还剩一半"],
      ["凛", "结论：够用"],
    ]);
    await waitUntil(
      () => live.received().includes('"duty":"服务器和备份"'),
      20_000,
      () => live.received(),
    );
    // Only the member's work is listed, named after what it was asked; it keeps to the tools it was given.
    expect(await tasks()).toEqual([["运维", "@运维 看一下磁盘"]]);
    const own = names(model.requests.find((item) => !main(item))!);
    expect(own).toEqual(expect.arrayContaining(["bash", "task_report", "task_lessons", "group_say", "group_history"]));
    expect(own).not.toContain("task_agent");
    // The private chat heard nothing of it.
    expect((await owner.call<{ messages: unknown[] }>("chat")).messages).toEqual([]);

    // Work it hands over in the background, as in the private chat, is this group's too, and the result comes back here.
    model.script = (next) => {
      if (!main(next)) return { toolCalls: [{ name: "task_report", input: { status: "succeeded", result: "备份正常" } }] };
      if (JSON.stringify(next.messages).includes("备份正常")) return once(next, "备份查完了");
      return called(next, "task_create")
        ? once(next, "交给后台了")
        : {
            toolCalls: [
              { name: "task_create", input: { agent: "运维", sessionTitle: "核对备份", title: "核对备份", instruction: "核对备份", timeLimitMinutes: 10 } },
            ],
          };
    };
    await speak("@凛 备份也核对一下");
    await waitUntil(async () => (await messages()).some(([who, text]) => who === "凛" && text === "备份查完了"), 30_000, debug);
    const { items } = await owner.call<{ items: { group?: string; instruction: string }[] }>("tasks");
    expect(items.find((task) => task.instruction === "核对备份")).toMatchObject({ group: id });

    // A word that names nobody reaches every member (user, 2026-12-18: as Grok's groups); one with nothing to add keeps silent.
    model.requests.length = 0;
    model.script = (next) =>
      main(next) ? once(next, "都在呢") : { toolCalls: [{ name: "task_report", input: { status: "succeeded", result: "没有要补充的", notify: false } }] };
    await speak("都在吗");
    await waitUntil(async () => model.requests.some((next) => !main(next)) && (await messages()).some(([, text]) => text === "都在呢"), 20_000, debug);
    await waitUntil(
      async () => (await owner.call<{ items: { status: string }[] }>("tasks")).items.every((task) => task.status !== "running" && task.status !== "queued"),
      20_000,
      debug,
    );
    expect((await messages()).filter(([, text]) => text === "没有要补充的")).toEqual([]);

    // It says something to one member privately; the answer comes back to it alone, and the page shows both as private.
    const whispers = async () =>
      (await owner.call<{ messages: (WebChatMessage & { sender?: string; to?: string })[] }>(`agents/groups/messages?id=${id}`)).messages
        .filter((message) => message.to)
        .map((message) => [message.sender, message.to, message.text]);
    const answered = (next: ModelRequest) => JSON.stringify(next.messages).includes("（私聊你）密码在保险柜");
    model.script = (next) => {
      if (!main(next)) return report("密码在保险柜");
      if (answered(next) || called(next, "group_whisper")) return finish;
      return { toolCalls: [{ name: "group_whisper", input: { to: "@运维", text: "备份密码放哪了？" } }] };
    };
    await speak("@凛 私下问问运维备份密码");
    await waitUntil(async () => (await whispers()).length === 2, 30_000, debug);
    expect(await whispers()).toEqual([
      ["凛", "运维", "备份密码放哪了？"],
      ["运维", "凛", "密码在保险柜"],
    ]);
    await waitUntil(async () => model.requests.some((next) => main(next) && answered(next)), 20_000, debug);

    // From the private chat it hands work to the group, and what came of it is told there.
    const inGroup = (next: ModelRequest) => names(next).includes("group_report");
    model.script = (next) => {
      if (!main(next)) return report("@凛 周报写好了");
      const heard = JSON.stringify(next.messages);
      if (!inGroup(next)) {
        if (heard.includes("周报已完成")) return once(next, "主人，周报好了");
        return called(next, "group_assign")
          ? once(next, "交给群里了")
          : { toolCalls: [{ name: "group_assign", input: { group: "机房", text: "写一份周报" } }] };
      }
      if (heard.includes("周报写好了"))
        return called(next, "group_report") ? finish : { toolCalls: [{ name: "group_report", input: { result: "周报已完成" } }] };
      return once(next, "@运维 写周报");
    };
    await owner.call("chat/send", { text: "让机房群写周报", clientId: randomUUID() });
    const privately = async () => (await owner.call<{ messages: WebChatMessage[] }>("chat")).messages.map((message) => message.text);
    await waitUntil(async () => (await privately()).includes("主人，周报好了"), 30_000, debug);
    expect(await privately()).toEqual(["让机房群写周报", "交给群里了", "主人，周报好了"]);
    expect((await messages()).slice(-3)).toEqual([
      ["凛", "写一份周报"],
      ["凛", "@运维 写周报"],
      ["运维", "@凛 周报写好了"],
    ]);

    await owner.call("agents/groups", { action: "remove", id });
    expect(await owner.call("agents/groups", { action: "create", title: "新群", members: [] })).toMatchObject({ ok: true });
  } finally {
    live.close();
  }
});
