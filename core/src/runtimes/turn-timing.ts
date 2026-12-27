import type { AgentInternalEvent } from "@yesimbot/agent-runtime";

/** A message that waited longer than this for its turn to start is logged as a warning. */
export const LATE_START_MS = 30_000;

/** Where the time between a message and its first reply went; the parts add up to `firstReplyMs`. */
export interface TurnParts {
  /** Held before a turn was asked for: the message batch, and deciding whether to answer. */
  readonly heldMs: number;
  /** Waiting for the conversation's earlier turn to end. */
  readonly queuedMs: number;
  /** Fitting the history into the model's context, summarizing included. */
  readonly contextMs: number;
  readonly modelMs: number;
  readonly toolsMs: number;
  /** On its way to the platform. */
  readonly sendMs: number;
}

/** One turn that answered chat messages, from the first of them. Without a reply the parts cover the whole turn. */
export interface TurnTiming extends TurnParts {
  readonly turnId: string;
  readonly receivedAt: number;
  /** Absent when the turn sent nothing. */
  readonly firstReplyMs?: number;
  readonly totalMs: number;
  /** The tool that took longest within the parts, all its calls together. */
  readonly slowestTool?: { readonly name: string; readonly ms: number };
}

type Mark =
  | { readonly at: number; readonly kind: "start" | "context" | "model" }
  | { readonly at: number; readonly kind: "tool"; readonly id: string; readonly name: string }
  | { readonly at: number; readonly kind: "tool-end"; readonly id: string };

/** Notes when each part of one turn began and reads the parts off at its end. */
export class TurnStopwatch {
  private readonly marks: Mark[] = [];
  private startedAt: number | undefined;
  private repliedAt: number | undefined;

  public constructor(
    private readonly receivedAt: number,
    private readonly askedAt: number,
  ) {}

  /** How long the message waited for the turn, once it started. */
  public get waitedMs(): number | undefined {
    return this.startedAt === undefined ? undefined : this.startedAt - this.receivedAt;
  }

  public see(event: AgentInternalEvent): void {
    const at = event.timestamp;
    if (event.type === "turn.start") {
      this.startedAt ??= at;
      this.marks.push({ at, kind: "start" });
    } else if (event.type === "tool.start") this.marks.push({ at, kind: "tool", id: event.toolCallId ?? event.toolName, name: event.toolName });
    else if (event.type === "tool.done" || event.type === "tool.failed" || event.type === "tool.blocked")
      this.marks.push({ at, kind: "tool-end", id: event.toolCallId ?? event.toolName });
  }

  /** The request's messages are being prepared from `from` to `to`. */
  public prepared(from: number, to: number): void {
    this.marks.push({ at: from, kind: "context" }, { at: to, kind: "model" });
  }

  public replied(at: number): void {
    this.repliedAt ??= at;
  }

  /** Undefined for a turn that never started. */
  public finish(turnId: string, endedAt: number): TurnTiming | undefined {
    const startedAt = this.startedAt;
    if (startedAt === undefined) return undefined;
    const until = this.repliedAt ?? endedAt;
    const parts = { contextMs: 0, modelMs: 0, toolsMs: 0, sendMs: 0 };
    const tools = new Map<string, number>();
    const running = new Map<string, { name: string; at: number }>();
    let preparing = false;
    let last = startedAt;
    const advance = (at: number) => {
      const next = Math.min(Math.max(at, last), until);
      const names = [...running.values()].map((tool) => tool.name);
      const part = names.some((name) => name !== "send_message") ? "toolsMs" : names.length ? "sendMs" : preparing ? "contextMs" : "modelMs";
      parts[part] += next - last;
      last = next;
    };
    const ended = (id: string, at: number) => {
      const tool = running.get(id);
      if (!tool) return;
      running.delete(id);
      if (tool.name !== "send_message") tools.set(tool.name, (tools.get(tool.name) ?? 0) + Math.max(0, Math.min(at, until) - Math.min(tool.at, until)));
    };
    // Events are read off a stream, so a mark can be noted after a later one.
    for (const mark of [...this.marks].sort((a, b) => a.at - b.at)) {
      advance(mark.at);
      if (mark.kind === "tool") running.set(mark.id, { name: mark.name, at: mark.at });
      else if (mark.kind === "tool-end") ended(mark.id, mark.at);
      else preparing = mark.kind === "context";
    }
    advance(until);
    for (const id of [...running.keys()]) ended(id, until);
    const [slowest] = [...tools].sort((a, b) => b[1] - a[1]);
    return {
      turnId,
      receivedAt: this.receivedAt,
      ...(this.repliedAt === undefined ? {} : { firstReplyMs: this.repliedAt - this.receivedAt }),
      totalMs: endedAt - this.receivedAt,
      heldMs: this.askedAt - this.receivedAt,
      queuedMs: startedAt - this.askedAt,
      ...parts,
      ...(slowest && slowest[1] > 0 ? { slowestTool: { name: slowest[0], ms: slowest[1] } } : {}),
    };
  }
}
