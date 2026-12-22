import { readAdminLoginBody, type AdminAuth } from "../admin-auth.js";
import type { Host } from "../host.js";
import { memoryService } from "../memory-service.js";
import { authorizeOwner } from "./plugins.js";

/** The service is resolved in this runtime; callers cannot select another tenant. */
export function installMemory(ctx: Host, auth: AdminAuth) {
  const path = "/yesimbot/api/v1/memory";
  ctx.server.get(path, async (http) => {
    if (!authorizeOwner(http, auth)) return;
    const memory = memoryService(ctx);
    if (!memory) {
      http.status = 503;
      http.body = { message: "memory_unavailable" };
      return;
    }
    const memories = await memory.list();
    if (authorizeOwner(http, auth)) http.body = { memories };
  });
  ctx.server.post(path, async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    const memory = memoryService(ctx);
    const respond = (status: number, message: string) => {
      http.status = status;
      http.body = { message };
    };
    if (!memory) return respond(503, "memory_unavailable");
    const input = (await readAdminLoginBody(http, 64 * 1024)) as Record<string, unknown> | null;
    // Reading the body took time: the session must still be there.
    if (!authorizeOwner(http, auth, true)) return;
    const { action, id, revision, text } = input ?? {};
    if (typeof id !== "string" || !Number.isSafeInteger(revision)) return respond(400, "invalid_memory_request");
    try {
      if (action === "delete") http.body = memory.delete({ id, revision: revision as number });
      else if (action === "update" && typeof text === "string") http.body = await memory.update({ id, revision: revision as number, text });
      else respond(400, "invalid_memory_request");
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (code === "memory_revision_conflict") respond(409, code);
      else if (code === "memory_not_found") respond(404, code);
      else if (code === "invalid_memory_content") respond(400, code);
      else throw error;
    }
  });
}
