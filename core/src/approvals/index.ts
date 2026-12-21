import { randomInt } from "node:crypto";

import { channelStorageDirectory } from "@yesimbot/contracts";
import { AppError, contentHash, ensureTables, newId, stateDb, transaction, type Clock } from "@yesimbot/foundation";

import type { ChannelContext } from "../channels/index.js";

export const APPROVAL_ERRORS = { approval_unknown: "approval_unknown", approval_decided: "approval_decided" } as const;

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;

const DDL = [
  `CREATE TABLE IF NOT EXISTS approvals_requests (
    id TEXT NOT NULL PRIMARY KEY,
    code TEXT NOT NULL,
    channel TEXT NOT NULL,
    context TEXT,
    actor_id TEXT,
    subject TEXT NOT NULL,
    binding TEXT NOT NULL,
    caller TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_via TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS approvals_requests_binding ON approvals_requests (binding, status)",
  "CREATE INDEX IF NOT EXISTS approvals_requests_status ON approvals_requests (status)",
  `CREATE TABLE IF NOT EXISTS approvals_rules (
    id TEXT NOT NULL PRIMARY KEY,
    server TEXT NOT NULL,
    tool TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (server, tool)
  )`,
] as const;

/** What an approval lets happen once. */
export type ApprovalSubject =
  /** A call of an MCP server's tool that may change something outside, with exactly these arguments. */
  | {
      readonly kind: "mcp-tool";
      readonly server: string;
      /** The server's own name for it, which an always-allow rule names. */
      readonly tool: string;
      /** The name the bot calls it by. */
      readonly name: string;
      readonly args: unknown;
    }
  /** A command a background task found too hard to undo to run on its own. */
  | { readonly kind: "task-command"; readonly taskId: string; readonly command: string; readonly reason: string };

export type ApprovalStatus = "pending" | "approved" | "denied" | "used" | "superseded";

/** Where the decision came from: the chat (`确认 <短码>`) or the console's card. */
export type ApprovalVia = "chat" | "console";

export interface ApprovalRecord {
  readonly id: string;
  /** What a person types in the chat to approve it: `确认 <code>`. */
  readonly code: string;
  /** The conversation it was asked in (`channelStorageDirectory`). */
  readonly channel: string;
  /** The conversation itself, which hears a decision made in the console; a task's command has none, the task hears it. */
  readonly context?: ChannelContext;
  /** Who asked for the call, and so the only one who may approve it in the chat. */
  readonly actorId?: string;
  readonly subject: ApprovalSubject;
  readonly status: ApprovalStatus;
  readonly createdAt: number;
  readonly decidedAt?: number;
  readonly decidedVia?: ApprovalVia;
}

/** A tool the owner always allows: its calls need no approval. */
export interface ApprovalRule {
  readonly id: string;
  readonly server: string;
  readonly tool: string;
  readonly createdAt: number;
}

export interface ApprovalRequest {
  readonly context?: ChannelContext;
  readonly channel: string;
  readonly actorId?: string;
  readonly subject: ApprovalSubject;
}

interface Row {
  id: string;
  code: string;
  channel: string;
  context: string | null;
  actor_id: string | null;
  subject: string;
  status: ApprovalStatus;
  created_at: number;
  decided_at: number | null;
  decided_via: ApprovalVia | null;
}

/**
 * Approvals of what the bot may not do on its own say: asked once, kept in the shared database so a restart forgets
 * none, decided either in the chat with the short code or on the console's card. An approval lets exactly the call it
 * names happen once; the owner may instead always allow a tool. A decision made in the console is told to whoever
 * waits on it (`decided`); one made in the chat is the chat's own message.
 */
export class Approvals {
  private readonly listeners = new Set<() => void>();
  private ready = false;

  public constructor(
    private readonly clock: Clock,
    private readonly decided: (record: ApprovalRecord) => Promise<void>,
  ) {}

  /**
   * The live request for exactly this call in this conversation, whoever asked: waiting for a decision, or approved and
   * not used yet.
   */
  public current(request: ApprovalRequest): ApprovalRecord | undefined {
    const row = this.db()
      .prepare("SELECT * FROM approvals_requests WHERE binding = ? AND status IN ('pending', 'approved') ORDER BY created_at DESC LIMIT 1")
      .get(binding(request)) as Row | undefined;
    return row && record(row);
  }

  /**
   * The live request for this call, asked now when there is none. A pending request of the same caller for the same
   * target with other arguments is superseded: only the latest call waits.
   */
  public request(request: ApprovalRequest): ApprovalRecord {
    const db = this.db();
    const created = transaction(db, () => {
      const live = this.current(request);
      if (live) return undefined;
      const now = this.clock.now();
      db.prepare("UPDATE approvals_requests SET status = 'superseded', decided_at = ? WHERE caller = ? AND status = 'pending'").run(now, caller(request));
      const id = newId();
      db.prepare(
        "INSERT INTO approvals_requests (id, code, channel, context, actor_id, subject, binding, caller, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
      ).run(
        id,
        code(),
        request.channel,
        request.context ? JSON.stringify(request.context) : null,
        request.actorId ?? null,
        JSON.stringify(request.subject),
        binding(request),
        caller(request),
        now,
      );
      return id;
    });
    if (!created) return this.current(request)!;
    this.changed();
    return this.get(created)!;
  }

  public get(id: string): ApprovalRecord | undefined {
    const row = this.db().prepare("SELECT * FROM approvals_requests WHERE id = ?").get(id) as Row | undefined;
    return row && record(row);
  }

  /** The requests waiting for a decision, oldest first. */
  public pending(): ApprovalRecord[] {
    return (this.db().prepare("SELECT * FROM approvals_requests WHERE status = 'pending' ORDER BY created_at").all() as unknown as Row[]).map(record);
  }

  /**
   * Approves or denies a pending request. `always` also allows its tool from now on (an MCP tool only). A decision made
   * in the console is told to whoever waits on it.
   */
  public async decide(id: string, decision: "approve" | "deny", via: ApprovalVia, options: { readonly always?: boolean } = {}): Promise<ApprovalRecord> {
    const db = this.db();
    const now = this.clock.now();
    const decided = transaction(db, () => {
      const current = this.get(id);
      if (!current) throw new AppError(APPROVAL_ERRORS.approval_unknown, { effect: "none" });
      if (current.status !== "pending") throw new AppError(APPROVAL_ERRORS.approval_decided, { effect: "none", detail: current.status });
      db.prepare("UPDATE approvals_requests SET status = ?, decided_at = ?, decided_via = ? WHERE id = ?").run(
        decision === "approve" ? "approved" : "denied",
        now,
        via,
        id,
      );
      if (decision === "approve" && options.always && current.subject.kind === "mcp-tool")
        db.prepare("INSERT OR IGNORE INTO approvals_rules (id, server, tool, created_at) VALUES (?, ?, ?, ?)").run(
          newId(),
          current.subject.server,
          current.subject.tool,
          now,
        );
      return this.get(id)!;
    });
    this.changed();
    if (via === "console") await this.decided(decided);
    return decided;
  }

  /** Uses an approved request for the one call it allows; false when it is not (or no longer) approved. */
  public use(id: string): boolean {
    const used = this.db().prepare("UPDATE approvals_requests SET status = 'used' WHERE id = ? AND status = 'approved'").run(id).changes > 0;
    if (used) this.changed();
    return used;
  }

  /** Whether the owner always allows this MCP tool. */
  public allowed(server: string, tool: string): boolean {
    return this.db().prepare("SELECT 1 FROM approvals_rules WHERE server = ? AND tool = ?").get(server, tool) !== undefined;
  }

  public rules(): ApprovalRule[] {
    return (
      this.db().prepare("SELECT id, server, tool, created_at FROM approvals_rules ORDER BY created_at").all() as unknown as {
        id: string;
        server: string;
        tool: string;
        created_at: number;
      }[]
    ).map((row) => ({ id: row.id, server: row.server, tool: row.tool, createdAt: row.created_at }));
  }

  public removeRule(id: string): void {
    if (this.db().prepare("DELETE FROM approvals_rules WHERE id = ?").run(id).changes > 0) this.changed();
  }

  /** Each change to the requests or rules; the returned function stops it. */
  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  private db() {
    if (!this.ready) {
      ensureTables("approvals", DDL);
      this.ready = true;
    }
    return stateDb();
  }
}

/** The conversation key approvals are filed under. */
export function approvalChannel(context: ChannelContext): string {
  return channelStorageDirectory(context);
}

/** JSON with object keys sorted, so the same arguments in another key order are the same call. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

/** Exactly this call in this conversation: the target and its arguments. */
function binding(request: ApprovalRequest): string {
  return contentHash(JSON.stringify([request.channel, ...target(request.subject)]));
}

/** This caller asking for this target, whatever the arguments: a newer call replaces an older one still waiting. */
function caller(request: ApprovalRequest): string {
  return contentHash(JSON.stringify([request.channel, request.actorId ?? null, ...target(request.subject).slice(0, -1)]));
}

/** What is to happen, its arguments last. */
function target(subject: ApprovalSubject): string[] {
  return subject.kind === "mcp-tool" ? ["mcp-tool", subject.server, subject.tool, canonical(subject.args)] : ["task-command", subject.taskId, subject.command];
}

function code(): string {
  let value = "";
  for (let index = 0; index < CODE_LENGTH; index += 1) value += CODE_ALPHABET.charAt(randomInt(CODE_ALPHABET.length));
  return value;
}

function record(row: Row): ApprovalRecord {
  return {
    id: row.id,
    code: row.code,
    channel: row.channel,
    ...(row.context ? { context: JSON.parse(row.context) as ChannelContext } : {}),
    ...(row.actor_id ? { actorId: row.actor_id } : {}),
    subject: JSON.parse(row.subject) as ApprovalSubject,
    status: row.status,
    createdAt: row.created_at,
    ...(row.decided_at !== null ? { decidedAt: row.decided_at } : {}),
    ...(row.decided_via ? { decidedVia: row.decided_via } : {}),
  };
}
