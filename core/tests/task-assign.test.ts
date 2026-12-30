import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { Tasks } from "../src/tasks/manager.js";
import { waitForTask } from "./helpers/wait.js";

// The account holder hands a bot work from its card, without a word to the main bot.
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const scope = { type: "direct", platform: "web", channelId: "owner", selfId: "webui", userId: "owner" } as const;
const origin = { scope, channel: "web-chat", session: "first.jsonl" };

async function harness() {
  const path = await mkdtemp(join(tmpdir(), "yib-task-assign-"));
  dirs.push(path);
  const notify = vi.fn(async (_record: unknown) => "delivered" as const);
  const manager = new Tasks(path, {
    prepare: async () => {
      throw new Error("no model here");
    },
    notify,
    diagnostic: vi.fn(),
    changed: vi.fn(),
  });
  await manager.saveAgent("ops", { duty: "服务器" });
  return { manager, notify };
}

it("opens a session named after the work's first line, for the account holder, and reports to the conversation", async () => {
  const { manager, notify } = await harness();
  const task = await manager.assign(origin, { agent: "ops", instruction: "查磁盘\n只看，不清理" }, "key-1");
  expect(task).toMatchObject({
    agent: "ops",
    channel: "web-chat",
    title: "查磁盘",
    instruction: "查磁盘\n只看，不清理",
    byOwner: true,
    source: { platform: "web", kind: "direct", actorIds: ["owner"], messageIds: ["key-1"] },
  });
  expect(await manager.threads.list()).toMatchObject([{ id: task.thread, agent: "ops", title: "查磁盘" }]);
  // Sent again after a lost answer, it is the same work.
  expect((await manager.assign(origin, { agent: "ops", instruction: "查磁盘\n只看，不清理" }, "key-1")).id).toBe(task.id);
  expect(await manager.threads.list()).toHaveLength(1);
  await waitForTask(async () => expect((await manager.store.get(task.id))?.status).toBe("failed"));
  await vi.waitFor(() => expect(notify).toHaveBeenCalledWith(expect.objectContaining({ id: task.id, byOwner: true })));
  await manager.stop();
});

it("leaves an archived session archived when the work was not taken", async () => {
  const { manager } = await harness();
  const first = await manager.assign(origin, { agent: "ops", instruction: "查磁盘" }, "key-1");
  await waitForTask(async () => expect((await manager.store.get(first.id))?.status).toBe("failed"));
  await manager.archiveThread(first.thread!, true);
  vi.spyOn(manager, "create").mockRejectedValueOnce(new Error("task_queue_full"));
  await expect(manager.assign(origin, { agent: "ops", instruction: "再查", session: first.thread }, "key-2")).rejects.toThrow("task_queue_full");
  expect((await manager.threads.get(first.thread!))?.archivedAt).toBeDefined();
  await manager.stop();
});

it("carries on a session named, an archived one too, and refuses another bot's", async () => {
  const { manager } = await harness();
  await manager.saveAgent("news", { duty: "资讯" });
  const first = await manager.assign(origin, { agent: "ops", instruction: "查磁盘" }, "key-1");
  await waitForTask(async () => expect((await manager.store.get(first.id))?.status).toBe("failed"));
  await manager.archiveThread(first.thread!, true);
  const next = await manager.assign(origin, { agent: "ops", instruction: "再清理一下", session: first.thread }, "key-2");
  expect(next.thread).toBe(first.thread);
  expect((await manager.threads.get(first.thread!))?.archivedAt).toBeUndefined();
  await expect(manager.assign(origin, { agent: "news", instruction: "x", session: first.thread }, "key-3")).rejects.toThrow("task_session_unknown");
  await expect(manager.assign(origin, { agent: "gone", instruction: "x" }, "key-4")).rejects.toThrow("task_agent_unknown");
  expect(await manager.threads.list()).toHaveLength(1);
  await manager.stop();
});
