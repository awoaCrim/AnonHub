import { taskDelegation, type ChannelContext } from "koishi-plugin-yesimbot/kernel";

import { readAdminLoginBody, type AdminAuth } from "../admin-auth.js";
import { channelScope } from "../conversation-history.js";
import type { Host } from "../host.js";
import type { BotGroup } from "../shared/agents.js";
import { TASK_PICTURE_PATH, type TaskStepsResponse } from "../shared/work.js";
import { IMAGE_MAX_BYTES, sendStoredFile } from "./chat-attachments.js";
import { groupStorage } from "./group-chat.js";
import { authorizeOwner } from "./plugins.js";
import { ChangeSignal, type TopicRegistry } from "./topics.js";

/** A resource kept with a conversation; anything else a step may name (a web address, a computer's file) is not read. */
const STORED_RESOURCE = /^(?:artifact:\/\/[\w-]+\/[0-9a-f-]{36}|asset:\/\/[0-9a-f]{32})$/;

/** The authenticated tenant relay selects the instance; no tenant argument is accepted. */
export function installTasks(ctx: Host, auth: AdminAuth, topics: TopicRegistry, groups: () => Promise<readonly BotGroup[]>) {
  const signal = new ChangeSignal();
  /** Core while it runs. Reading the service before Core is up (a page open during a restart) warns and fails. */
  let core: Host["yesimbot"] | undefined;
  const tasks = () => {
    if (!core) throw new Error("runtime_not_ready");
    return core.tasks;
  };
  ctx.inject(["yesimbot"], (scope) => {
    const current = scope.yesimbot;
    core = current;
    const off = current.tasks.subscribe(() => signal.emit());
    scope.on("dispose", () => {
      off();
      if (core === current) core = undefined;
      signal.emit();
    });
    signal.emit();
  });
  /** Archived tasks stay out of the console; the bot's task tools still read them. */
  const listed = async () => {
    const rows = await tasks().store.list();
    // What a bot only said in a group is in the group; a run that did something there is work to follow.
    const talk = (task: (typeof rows)[number]) => !!task.group && task.kind !== "schedule" && !task.workedAt;
    // A schedule's run (a heartbeat's too) is a temporary agent, thrown away once it reports: no activity to follow
    // (user, 2026-12-08).
    // What the main bot hands over from its conversation in a group is that group's work too.
    const channels = new Map((await groups()).map((group) => [groupStorage(group.id), group.id]));
    const shown = rows.filter((task) => !task.archivedAt && !talk(task) && task.kind !== "schedule");
    // Whose conversation each task came from: the panel shows every conversation's work and names the others.
    const scopes = new Map(
      await Promise.all(
        [...new Set(shown.map((task) => task.channel))].map(async (channel) => [channel, await channelScope(ctx, channel).catch(() => undefined)] as const),
      ),
    );
    return shown.map((task) => {
      const group = task.group ?? channels.get(task.channel);
      const scope = scopes.get(task.channel);
      return { ...task, delegation: taskDelegation(task), ...(group ? { group } : {}), ...(scope ? { scope } : {}) };
    });
  };
  /** Every bot's sessions, as the tasks name them. */
  const sessions = async () => (await tasks().threads.list()).map(({ id, agent, title, group }) => ({ id, agent, title, ...(group ? { group } : {}) }));
  const unregister = topics.register({
    name: "tasks",
    authorize: (session) => session.role === "owner",
    get: async () => ({ items: await listed(), sessions: await sessions() }),
    subscribe: (listener) => signal.subscribe(listener),
  });
  ctx.on("dispose", unregister);
  ctx.server.get("/yesimbot/api/v1/tasks", async (http) => {
    if (!authorizeOwner(http, auth)) return;
    try {
      const [items, kept] = await Promise.all([listed(), sessions()]);
      if (authorizeOwner(http, auth)) http.body = { items, sessions: kept };
    } catch {
      http.status = 503;
      http.body = { message: "tasks_unavailable" };
    }
  });
  /**
   * A task's steps so far, from `from` on. The panel asks again from its first step still running while the task runs.
   */
  ctx.server.get("/yesimbot/api/v1/tasks/steps", async (http) => {
    if (!authorizeOwner(http, auth)) return;
    const id = String(http.query.id ?? "");
    const from = Number(http.query.from ?? 0);
    if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isSafeInteger(from) || from < 0) {
      http.status = 400;
      http.body = { message: "invalid_task_request" };
      return;
    }
    try {
      const steps: TaskStepsResponse = await tasks().steps(id, from);
      if (authorizeOwner(http, auth)) http.body = steps;
    } catch (error) {
      const missing = error instanceof Error && error.message === "task_not_found";
      http.status = missing ? 404 : 503;
      http.body = { message: missing ? "task_not_found" : "tasks_unavailable" };
    }
  });
  /** A picture a task's step took, made or looked at, from the conversation the task belongs to. */
  ctx.server.get(TASK_PICTURE_PATH, async (http) => {
    if (!authorizeOwner(http, auth)) return;
    const { id, uri } = http.query;
    const missing = () => {
      http.status = 404;
      http.body = { message: "picture_not_found" };
    };
    if (typeof id !== "string" || typeof uri !== "string" || !STORED_RESOURCE.test(uri)) return missing();
    const task = await core?.tasks.store.get(id);
    const scope = task && (await channelScope(ctx, task.channel));
    if (!core || !scope) return missing();
    const opened = await (await core.resource.get(scope as ChannelContext)).open(uri);
    if (!opened || opened.bytes.byteLength > IMAGE_MAX_BYTES) return missing();
    // Neither kind of resource ever changes under its address.
    if (authorizeOwner(http, auth)) sendStoredFile(http, opened.bytes, opened.filename ?? "picture", http.query.download === "1", true);
  });
  /** `{ ids, archived }`: archives finished tasks, or brings them back (the toast's 撤销); answers the IDs it changed. */
  ctx.server.post("/yesimbot/api/v1/tasks/archive", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    let body: Record<string, unknown>;
    try {
      body = (await readAdminLoginBody(http, 12000)) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const ids = body.ids;
    if (
      Object.keys(body).some((key) => key !== "ids" && key !== "archived") ||
      typeof body.archived !== "boolean" ||
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 200 ||
      ids.some((id) => typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id))
    ) {
      http.status = 400;
      http.body = { message: "invalid_task_request" };
      return;
    }
    try {
      const changed = await tasks().archive(ids as string[], body.archived);
      if (authorizeOwner(http, auth, true)) http.body = { ids: changed };
    } catch {
      http.status = 503;
      http.body = { message: "tasks_unavailable" };
    }
  });
  ctx.server.post("/yesimbot/api/v1/tasks/update", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    try {
      const session = auth.sessionFromCookie(http.get("cookie"));
      const body = (await readAdminLoginBody(http, 12000)) as Record<string, unknown>;
      if (Object.keys(body).some((key) => !["id", "action"].includes(key)) || typeof body.id !== "string" || !/^[a-f0-9-]{36}$/.test(body.id))
        throw Error("invalid_task_request");
      if (auth.sessionFromCookie(http.get("cookie")) !== session) {
        http.status = 401;
        http.body = { message: "login_required" };
        return;
      }
      if (body.action === "cancel") http.body = await tasks().cancel(body.id);
      else throw Error("invalid_task_request");
    } catch (error) {
      http.status = 400;
      const missing = error instanceof Error && error.name === "AppError" && "code" in error && error.code === "task_not_found";
      http.body = { message: missing ? "task_not_found" : "task_update_failed" };
    }
  });
}
