import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentTool } from "@yesimbot/agent-runtime";
import { channelStorageDirectory } from "@yesimbot/contracts";
import { manualClock } from "@yesimbot/foundation";
import { afterEach, expect, it, vi } from "vitest";

import { Channels, type ChannelContext } from "../../../core/src/channels/index.js";
import type { SkillfulPlugin } from "../../../core/src/skills/index.js";
import { installNotificationLinks, NOTIFICATION_LINKS_PATH, type NotificationLinkOptions } from "../src/webui/notification-links.js";
import { fakeHost } from "./fixtures/fake-host.js";

vi.mock("../src/webui/plugins.js", () => ({ authorizeOwner: (http: { owner?: boolean }) => http.owner === true }));

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

const web: ChannelContext = { type: "direct", platform: "web", channelId: "owner.abc", selfId: "bot", userId: "owner.abc" };
const chat: ChannelContext = { type: "direct", platform: "onebot", channelId: "private:7", selfId: "bot-1", userId: "7" };

type Http = { owner: boolean; request: { body: unknown }; params: Record<string, string>; set: () => void; body?: unknown; status: number };

async function fixture(options: Partial<NotificationLinkOptions> = {}, origin: string | undefined = "https://bot.example") {
  const root = await mkdtemp(join(tmpdir(), "yesimbot-notification-links-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const channels = new Channels({ basePath: join(root, "data") });
  await channels.start();
  for (const context of [web, chat]) await (await channels.resolve(context)).conversation.init();
  const deliver = vi.fn(async (_event: Record<string, unknown>) => {});
  const clock = manualClock(1_700_000_000_000);
  const bots = [
    { platform: "web", selfId: "bot", status: 1 },
    { platform: "onebot", selfId: "bot-1", status: 1 },
  ];
  /** One process of the console over the same files. */
  const boot = () => {
    const routes = new Map<string, (http: Http) => unknown>();
    const use = vi.fn((_plugin: { setup(context: ChannelContext): SkillfulPlugin }) => () => {});
    const host = Object.assign(fakeHost({ baseDir: root, clock, loader: { config: { plugins: { yesimbot: { basePath: join(root, "data") } } } } }), {
      bots,
      server: {
        get: (path: string, handler: (http: Http) => unknown) => routes.set(`GET ${path}`, handler),
        post: (path: string, handler: (http: Http) => unknown) => routes.set(`POST ${path}`, handler),
      },
      yesimbot: { messenger: { deliver }, agent: { use } },
    });
    installNotificationLinks(host as never, { publicOrigin: origin } as never, { maxCharacters: 100, perMinute: 30, local: false, ...options });
    const call = async (route: string, body?: unknown, params: Record<string, string> = {}) => {
      const http: Http = { owner: true, request: { body }, params, set: vi.fn(), status: 200 };
      await routes.get(route)!(http);
      return http;
    };
    /** What an outside service does with the address it was given. */
    const notify = (url: string, body: unknown) => {
      const [id, token] = url.split("/").slice(-2);
      return call("POST /yesimbot/hooks/:id/:token", body, { id: id!, token: token! });
    };
    const tool = (context: ChannelContext) => use.mock.calls[0]![0].setup(context).tools![0] as AgentTool<unknown>;
    const run = async (context: ChannelContext, input: unknown) => (await tool(context).execute(input, {} as never)) as Record<string, never>;
    return { call, notify, run, use };
  };
  return { ...boot(), boot, deliver, clock, bots };
}

it("brings what a service sends to the link into the very conversation whose bot opened it", async () => {
  const { run, notify, deliver } = await fixture();
  const { url } = await run(web, { action: "create", title: "查资料" });
  expect(url).toMatch(/^https:\/\/bot\.example\/yesimbot\/hooks\/[^/]+\/[a-f0-9]{64}$/);

  const answer = await notify(url, { content: "结果：42", platform: "onebot", selfId: "bot-1" });
  expect([answer.status, answer.body]).toEqual([200, { ok: true }]);
  const event = deliver.mock.calls[0]![0];
  expect(event).toMatchObject({ platform: "web", selfId: "bot", channel: { id: "owner.abc", type: 1 }, user: { id: "owner.abc" }, link: { title: "查资料" } });
  expect(event.text).toContain("结果：42");
  // Later turns still know what came.
  expect(event.historyNote).toContain("结果：42");

  await notify(url, "纯文本也行");
  expect(deliver.mock.calls[1]![0].text).toContain("纯文本也行");
});

it("answers a sender honestly: stored, repeated, too long, too often, offline or not stored", async () => {
  const { run, notify, deliver, clock, bots } = await fixture({ perMinute: 6 });
  const { url } = await run(chat, { action: "create", title: "构建" });
  deliver.mockRejectedValueOnce(new Error("disk full"));
  expect((await notify(url, { content: "done", event_id: "build-1" })).status).toBe(503);
  // Not stored, so the sender's retry counts.
  expect((await notify(url, { content: "done", event_id: "build-1" })).body).toEqual({ ok: true });
  expect((await notify(url, { content: "done", event_id: "build-1" })).body).toEqual({ ok: true, duplicate: true });
  expect(deliver).toHaveBeenCalledTimes(2);
  expect((await notify(url, { content: "x".repeat(101) })).body).toEqual({ ok: false, error: "content_too_long", max_characters: 100 });
  expect((await notify(url, { text: "no content" })).status).toBe(400);
  bots[1]!.status = 0;
  expect((await notify(url, { content: "hi" })).status).toBe(503);
  bots[1]!.status = 1;
  expect((await notify(url, { content: "hi" })).status).toBe(429);
  clock.advance(60_000);
  expect((await notify(url, { content: "hi" })).status).toBe(200);
});

it("keeps links and heard notifications over a restart, and a removed link opens nothing", async () => {
  const f = await fixture();
  const { id, url } = await f.run(web, { action: "create", title: "任务" });
  await f.notify(url, { content: "done", event_id: "1" });

  const next = f.boot();
  expect((await next.notify(url, { content: "done", event_id: "1" })).body).toEqual({ ok: true, duplicate: true });
  expect((await next.notify(url.replace(/.{64}$/, "f".repeat(64)), { content: "hi" })).status).toBe(404);
  // Another conversation neither sees the link nor removes it.
  expect(await next.run(chat, { action: "list" })).toEqual({ ok: true, links: [] });
  expect(await next.run(chat, { action: "remove", id })).toEqual({ ok: false, error: "link_not_found" });
  expect(await next.run(web, { action: "remove", id })).toEqual({ ok: true, removed: id });
  expect((await next.notify(url, { content: "hi" })).status).toBe(404);
  expect(f.deliver).toHaveBeenCalledTimes(1);
});

it("lets the owner open and remove links for any conversation there is", async () => {
  const { call, notify, run, deliver } = await fixture();
  const list = (await call(`GET ${NOTIFICATION_LINKS_PATH}`)).body;
  expect(list).toEqual({ links: [], maxCharacters: 100 });
  expect((await call(`POST ${NOTIFICATION_LINKS_PATH}`, { action: "create", conversation: "direct-none", title: "x" })).status).toBe(400);
  const created = await call(`POST ${NOTIFICATION_LINKS_PATH}`, { action: "create", conversation: channelStorageDirectory(web), title: "监控" });
  const [link] = (created.body as { links: { id: string; title: string; path: string }[] }).links;
  expect(link).toMatchObject({ title: "监控", conversation: channelStorageDirectory(web) });
  await notify(link!.path, { content: "磁盘快满了" });
  expect(deliver).toHaveBeenCalledOnce();
  // Production, 2026-12-24: the bot tidied up after a job; a lasting link the owner had opened must outlive that.
  expect(await run(web, { action: "list" })).toMatchObject({ links: [{ id: link!.id, openedBy: "owner" }] });
  expect(await run(web, { action: "remove", id: link!.id })).toMatchObject({ ok: false, error: "owner_link" });
  expect((await call(`POST ${NOTIFICATION_LINKS_PATH}`, { action: "remove", id: link!.id })).body).toEqual({ links: [], maxCharacters: 100 });
});

it("routes a lasting link's content to the conversation it names, and only where that conversation's bot gave out its ID", async () => {
  const { call, notify, run, deliver } = await fixture();
  const created = await call(`POST ${NOTIFICATION_LINKS_PATH}`, { action: "create", conversation: channelStorageDirectory(web), title: "助理" });
  const { path } = (created.body as { links: { path: string }[] }).links[0]!;
  const { conversation } = await run(chat, { action: "conversation_id" });
  expect(await run(chat, { action: "conversation_id" })).toEqual({ ok: true, conversation });
  // Nothing of the person's account is told to an outsider.
  expect(conversation).toMatch(/^[a-f0-9]{12}$/);

  await notify(path, { content: "给 QQ 的", conversation });
  expect(deliver.mock.calls[0]![0]).toMatchObject({ platform: "onebot", channel: { id: "private:7" }, user: { id: "7" } });
  await notify(path, { content: "没写去哪" });
  expect(deliver.mock.calls[1]![0]).toMatchObject({ platform: "web" });
  expect((await notify(path, { content: "x", conversation: channelStorageDirectory(chat) })).body).toEqual({ ok: false, error: "conversation_not_found" });
  // A link a bot opened leads to its own conversation only.
  const { url } = await run(web, { action: "create", title: "一次性" });
  expect((await notify(url, { content: "x", conversation })).status).toBe(404);
  expect(deliver).toHaveBeenCalledTimes(2);
});

it("offers the bot no link where no outside service could reach it", async () => {
  expect((await fixture({ local: true })).use).not.toHaveBeenCalled();
  expect((await fixture({}, "")).use).not.toHaveBeenCalled();
});
