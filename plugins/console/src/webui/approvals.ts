import { redact } from "@yesimbot/foundation";
import { APPROVAL_ERRORS, type ApprovalRecord } from "koishi-plugin-yesimbot/kernel";

import { readAdminLoginBody, type AdminAuth } from "../admin-auth.js";
import { channelScope } from "../conversation-history.js";
import type { Host } from "../host.js";
import type { ApprovalView, ApprovalsSnapshot } from "../shared/approvals.js";
import { authorizeOwner } from "./plugins.js";
import { ChangeSignal, type TopicRegistry } from "./topics.js";

const ID = /^[a-f0-9-]{36}$/;

/**
 * What the bot waits on the owner's approval for, as cards beside the chat: approve once, always allow the tool, or
 * refuse. A decision here is told to the conversation or task that asked; the chat's `确认 <短码>` decides the same.
 */
export function installApprovals(ctx: Host, auth: AdminAuth, topics: TopicRegistry) {
  const signal = new ChangeSignal();
  let core: Host["yesimbot"] | undefined;
  const approvals = () => {
    if (!core) throw new Error("runtime_not_ready");
    return core.approvals;
  };
  ctx.inject(["yesimbot"], (scope) => {
    const current = scope.yesimbot;
    core = current;
    const off = current.approvals.subscribe(() => signal.emit());
    scope.on("dispose", () => {
      off();
      if (core === current) core = undefined;
      signal.emit();
    });
    signal.emit();
  });
  const snapshot = async (): Promise<ApprovalsSnapshot> => {
    const pending = approvals().pending();
    const scopes = new Map(
      await Promise.all(
        [...new Set(pending.map((record) => record.channel))].map(
          async (channel) => [channel, await channelScope(ctx, channel).catch(() => undefined)] as const,
        ),
      ),
    );
    return { pending: pending.map((record) => view(record, scopes.get(record.channel))), rules: approvals().rules() };
  };
  const unregister = topics.register({
    name: "approvals",
    authorize: (session) => session.role === "owner",
    get: snapshot,
    subscribe: (listener) => signal.subscribe(listener),
  });
  ctx.on("dispose", unregister);

  ctx.server.get("/yesimbot/api/v1/approvals", async (http) => {
    if (!authorizeOwner(http, auth)) return;
    try {
      http.body = await snapshot();
    } catch {
      http.status = 503;
      http.body = { message: "approvals_unavailable" };
    }
  });

  /** `{ id, decision }`: `approve`, `always` (approve and always allow its tool) or `deny`. */
  ctx.server.post("/yesimbot/api/v1/approvals/decide", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    const body = (await readAdminLoginBody(http, 4000).catch(() => ({}))) as Record<string, unknown>;
    const decision = body.decision;
    if (typeof body.id !== "string" || !ID.test(body.id) || (decision !== "approve" && decision !== "always" && decision !== "deny")) {
      http.status = 400;
      http.body = { message: "invalid_approval_request" };
      return;
    }
    try {
      await approvals().decide(body.id, decision === "deny" ? "deny" : "approve", "console", { always: decision === "always" });
      http.body = { ok: true };
    } catch (error) {
      const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
      http.status = code === APPROVAL_ERRORS.approval_unknown || code === APPROVAL_ERRORS.approval_decided ? 409 : 400;
      http.body = { message: code ?? "approval_failed", code: code ?? "approval_failed" };
    }
  });

  ctx.server.post("/yesimbot/api/v1/approvals/rules/remove", async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    const body = (await readAdminLoginBody(http, 1000).catch(() => ({}))) as Record<string, unknown>;
    if (typeof body.id !== "string" || !ID.test(body.id)) {
      http.status = 400;
      http.body = { message: "invalid_approval_request" };
      return;
    }
    approvals().removeRule(body.id);
    http.body = { ok: true };
  });
}

/** A pending request as its card shows it; arguments as indented JSON, known secrets masked. */
function view(record: ApprovalRecord, scope: ApprovalView["scope"]): ApprovalView {
  const subject = record.subject;
  return {
    id: record.id,
    code: record.code,
    channel: record.channel,
    ...(scope ? { scope } : {}),
    createdAt: record.createdAt,
    ...(subject.kind === "mcp-tool"
      ? { kind: "mcp-tool", server: subject.server, tool: subject.tool, detail: redact(JSON.stringify(subject.args, null, 2)) }
      : { kind: "task-command", taskId: subject.taskId, detail: redact(subject.command), reason: subject.reason }),
  };
}
