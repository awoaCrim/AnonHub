import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { callThenReport, FakeModel } from "../src/fake-model.js";
import { startHost, waitUntil, type Host } from "../src/host.js";
import { WebChatClient } from "../src/web-client.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const TOKEN = "e2e-vault-token-7421";

let model: FakeModel;
let host: Host;
let owner: WebChatClient;

const debug = () => `${host.output().slice(-3000)}\nmodel requests: ${model.requests.length}`;

beforeAll(async () => {
  model = await FakeModel.start();
  host = await startHost({ model, allowedChannels: [], modules: { "yesimbot-workspace": {} }, secrets: { demo: TOKEN } });
  owner = await WebChatClient.login(host.url, host.admin.username, host.admin.password);
});

afterAll(async () => {
  await host?.stop();
  await model?.close();
});

// The model names a credential; the command gets its value; nothing the model is sent ever holds it.
it("gives a command the owner's credential by name and never shows the model its value", async () => {
  model.script = callThenReport("bash", () => ({ description: "用令牌", command: "printf %s {{secret:demo}} | wc -c; echo {{secret:demo}}" }));
  await owner.send("用 demo 令牌试一下");
  await waitUntil(async () => (await owner.botMessages()).length === 1, 30_000, debug);
  const answer = (await owner.botMessages())[0]!.text;
  expect(answer).toContain(String(TOKEN.length));
  expect(answer).toContain("{{secret:demo}}");
  expect(answer).not.toContain(TOKEN);
  expect(model.requests.length).toBeGreaterThan(1);
  for (const request of model.requests) expect(request.prompt).not.toContain(TOKEN);
  expect(model.requests[0]!.prompt).toContain("- demo");
});

it("never hands the value back to the console", async () => {
  const { config } = await owner.call<{ config: { secrets: { name: string; value: unknown }[] } }>(`plugins/config?path=yesimbot`);
  expect(config.secrets).toEqual([{ name: "demo", note: "", value: { $secret: true, sourcePath: ["secrets", "0", "value"] } }]);
  expect(JSON.stringify(config)).not.toContain(TOKEN);
});
