import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { FakeModel, replyOnce } from "../src/fake-model.js";
import { startHost, waitUntil, type Host } from "../src/host.js";
import { WebChatClient } from "../src/web-client.js";

let model: FakeModel;
let host: Host;
let owner: WebChatClient;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

// Made up.
const KEY = "sk-proj-" + "Q9w8E7r6T5y4U3i2O1p0A9s8";
const EMAIL = "li.lei@example.com";
const debug = () => `${host.output().slice(-3000)}\nmodel requests: ${model.requests.length}`;

beforeAll(async () => {
  model = await FakeModel.start();
  host = await startHost({ model, allowedChannels: [], modules: { "yesimbot-privacy": { personal: ["email"] } } });
  owner = await WebChatClient.login(host.url, host.admin.username, host.admin.password);
});

afterAll(async () => {
  await host?.stop();
  await model?.close();
});

describe("privacy", () => {
  it("sends the model placeholders and the chat the real values, turn after turn", async () => {
    // The model only ever sees placeholders, and writes them back.
    model.script = replyOnce((request) => `记下了：${(request.prompt.match(/\{\{(?:API_KEY|EMAIL)_[a-z2-7]{8}\}\}/g) ?? []).join(" ")}`);
    await owner.send(`我的 key 是 ${KEY}，邮箱 ${EMAIL}`);
    await waitUntil(async () => (await owner.botMessages()).length === 1, 20_000, debug);
    expect((await owner.botMessages())[0]!.text).toBe(`记下了：${KEY} ${EMAIL}`);

    // The next turn's history holds the real values (the user's and the bot's own message); the model still gets none.
    model.script = replyOnce("好的");
    await owner.send("还记得吗");
    await waitUntil(async () => (await owner.botMessages()).length === 2, 20_000, debug);
    expect(model.requests.length).toBeGreaterThan(2);
    for (const request of model.requests) {
      expect(request.prompt).not.toContain(KEY);
      expect(request.prompt).not.toContain(EMAIL);
    }
    expect(model.requests.at(-1)!.prompt).toMatch(/\{\{API_KEY_[a-z2-7]{8}\}\}/);
  });
});
