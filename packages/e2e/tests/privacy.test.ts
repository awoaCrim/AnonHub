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
  // Masked only on a connection that chose it (模型 › 连接 › 高级 › 隐私保护).
  host = await startHost({ model, connection: { privacy: true }, allowedChannels: [], modules: { "yesimbot-privacy": { personal: ["email"] } } });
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

  it("shows 设置 › 隐私 what was masked, and previews a text without counting it", async () => {
    const live = await owner.follow("privacy");
    try {
      await waitUntil(async () => live.received().includes('"masked"'), 10_000, debug);
      // The key and the email are two values however many requests carried them.
      expect(live.received()).toContain('{"label":"密钥","count":1}');
      expect(live.received()).toContain('{"label":"邮箱","count":1}');
    } finally {
      live.close();
    }
    const preview = await owner.call<{ text: string }>("privacy/preview", { text: `再发一次 ${KEY}，新邮箱 han.mei@example.com` });
    expect(preview.text).toMatch(/^再发一次 \{\{API_KEY_[a-z2-7]{8}\}\}，新邮箱 \{\{EMAIL_[a-z2-7]{8}\}\}$/);
    const again = await owner.follow("privacy");
    try {
      await waitUntil(async () => live.received().includes('"masked"') && again.received().includes('"masked"'), 10_000, debug);
      expect(again.received()).toContain('{"label":"邮箱","count":1}');
    } finally {
      again.close();
    }
  });
});

describe("privacy on a connection that did not choose it", () => {
  it("sends the model the real text", async () => {
    const plain = await FakeModel.start();
    const other = await startHost({ model: plain, allowedChannels: [], modules: { "yesimbot-privacy": {} } });
    try {
      const client = await WebChatClient.login(other.url, other.admin.username, other.admin.password);
      plain.script = replyOnce("好的");
      await client.send(`我的 key 是 ${KEY}`);
      await waitUntil(
        async () => (await client.botMessages()).length === 1,
        20_000,
        () => other.output().slice(-3000),
      );
      expect(plain.requests.at(-1)!.prompt).toContain(KEY);
    } finally {
      await other.stop();
      await plain.close();
    }
  });
});
