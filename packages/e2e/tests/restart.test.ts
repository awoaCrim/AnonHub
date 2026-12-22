import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { currentMessage, FakeModel, replyOnce } from "../src/fake-model.js";
import { FakeNapcat } from "../src/fake-napcat.js";
import { startHost, waitUntil, type Host } from "../src/host.js";
import { WebChatClient } from "../src/web-client.js";

// Each file boots a whole host; also holds when the repository-wide run uses its shorter defaults.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const BOT = "10001";
const FRIEND = "20002";

let model: FakeModel;
let host: Host;
let napcat: FakeNapcat;

const debug = () => `${host.output().slice(-4000)}\nmodel requests: ${model.requests.length}\nsends: ${JSON.stringify(napcat.sends)}`;

beforeAll(async () => {
  model = await FakeModel.start();
  host = await startHost({ model, qq: { account: BOT }, allowedChannels: [{ platform: "onebot", channelId: `private:${FRIEND}` }] });
  napcat = await FakeNapcat.connect(host.onebotUrl!, BOT);
  await waitUntil(() => napcat.calls.some((call) => call.action === "get_login_info"), 10_000, debug);
});

afterAll(async () => {
  napcat?.close();
  await host?.stop();
  await model?.close();
});

// Production, 2026-12: every deploy restarted the host, and a message it was still answering got no answer at all.
it("answers, once the host is back and the account online again, a message a restart cut off", async () => {
  let restarted = false;
  const answer = replyOnce("重启后的回答");
  model.script = (request) => {
    if (!request.tools.some((tool) => tool.function.name === "send_message")) return { text: "摘要" };
    // Before the restart the model never answers: the turn is still running when the host stops.
    return restarted ? answer(request) : new Promise(() => {});
  };
  napcat.privateMessage(FRIEND, "重启前的问题");
  await waitUntil(() => model.turnsFor("重启前的问题").length > 0, 20_000, debug);

  restarted = true;
  napcat.close();
  await host.restart();
  napcat = await FakeNapcat.connect(host.onebotUrl!, BOT);
  await waitUntil(() => napcat.sends.length > 0, 30_000, debug);
  expect(napcat.sends).toEqual([expect.objectContaining({ target: { kind: "private", userId: FRIEND }, text: "重启后的回答" })]);
  const recovered = model.turnsFor("重启前的问题").at(-1)!;
  expect(currentMessage(recovered)).toContain("重启前的问题");
  expect(recovered.prompt.split("重启前的问题")).toHaveLength(2);
});

// Production, 2026-12: every deploy signed the owner out of the phone app and the console.
it("keeps the owner signed in to the console and the web chat", async () => {
  const owner = await WebChatClient.login(host.url, host.admin.username, host.admin.password);
  await host.restart();
  await waitUntil(async () => (await owner.status()) !== 503, 20_000, debug);
  expect(await owner.status()).toBe(200);
});
