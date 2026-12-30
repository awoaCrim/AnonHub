import type { AdminAuth } from "../admin-auth.js";
import type { Host } from "../host.js";
import type { LogsSnapshot, SystemSnapshot, WebUILogEntry } from "../shared/webui.js";
import { authorizeOwner } from "./plugins.js";
import { ChangeSignal, type TopicRegistry } from "./topics.js";

export function installSystem(ctx: Host, auth: AdminAuth, topics: TopicRegistry, tenant = false) {
  ctx.server.get("/yesimbot/api/v1/system", (http) => {
    if (!authorizeOwner(http, auth)) return;
    // The manager uses an internal owner cookie when relaying a member's child requests.
    if (tenant) {
      http.status = 403;
      http.body = { message: "owner_required" };
      return;
    }
    const config = ctx.loader.config as unknown as { port?: unknown; host?: unknown };
    const body: SystemSnapshot = {
      port: ctx.server.port ?? (typeof config.port === "number" ? config.port : null),
      host: ctx.server.listenHost ?? (typeof config.host === "string" ? config.host : ""),
      baseDir: ctx.baseDir,
      nodeVersion: process.version,
      uptime: process.uptime(),
    };
    http.body = body;
  });

  const startedAt = Math.floor(ctx.clock.now() - process.uptime() * 1000);
  const entries: WebUILogEntry[] = [];
  const signal = new ChangeSignal();
  let disposed = false;
  const stopLog = ctx.onLog((record) => {
    if (disposed || record.timestamp < startedAt) return;
    entries.push({
      id: record.id,
      timestamp: record.timestamp,
      level: record.level,
      name: record.name.length > 256 ? "[logger name too large]" : record.name,
      content: record.content.length > 16_384 ? "[log entry too large]" : record.content,
    });
    if (entries.length > 500) entries.splice(0, entries.length - 500);
    if (signal.size) signal.emit();
  });
  const unregister = topics.register({
    name: "logs",
    authorize: (session) => !tenant && session.role !== "member",
    get: async (): Promise<LogsSnapshot> => ({ entries: [...entries] }),
    subscribe: (listener) => signal.subscribe(listener),
  });
  ctx.on("dispose", () => {
    disposed = true;
    stopLog();
    entries.length = 0;
    unregister();
  });
  return { stopLog };
}
