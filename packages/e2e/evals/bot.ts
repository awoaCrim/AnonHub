import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { startHost, waitUntil, type Host, type ModelService } from "../src/host.js";
import { WebChatClient } from "../src/web-client.js";

/** A real model thinks, and its service queues. */
const TURN_TIMEOUT_MS = 300_000;

/** One tool the model called, with what it asked for. */
export interface Call {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

/** What the bot did from one message to the end of its work on it. */
export interface Turn {
  /** What the owner got to see. */
  readonly replies: readonly string[];
  /** Every call but those that speak or end the turn. */
  readonly calls: readonly Call[];
  /** How often the model stopped on plain text, which nobody sees, and had to be reminded to send it. */
  readonly unsent: number;
}

interface Entry {
  readonly type: string;
  readonly data: { readonly type?: string; readonly role?: string; readonly content?: unknown };
}

const SPEAKING = new Set(["send_message", "finish"]);

/** A freshly started bot with a real model and nothing in its history, and its owner in the web chat. */
export class Bot {
  private constructor(
    private readonly host: Host,
    private readonly owner: WebChatClient,
  ) {}

  static async start(model: ModelService): Promise<Bot> {
    // The clock of the machine never keeps a heartbeat from running.
    const host = await startHost({ model, allowedChannels: [], core: { heartbeat: { quietStart: "00:00", quietEnd: "00:00" } } });
    return new Bot(host, await WebChatClient.login(host.url, host.admin.username, host.admin.password));
  }

  stop(): Promise<void> {
    return this.host.stop();
  }

  /** The owner says `text` and waits until the bot is done with it. */
  async say(text: string): Promise<Turn> {
    const before = await this.mark();
    await this.owner.send(text);
    await waitUntil(
      async () => (await this.settled()) > before.settled && (await this.owner.idle()),
      TURN_TIMEOUT_MS,
      () => this.host.output(),
    );
    return this.since(before);
  }

  /** A heartbeat with this plan comes due now; what the bot does until it is over, telling the owner included. */
  async heartbeat(title: string, prompt: string): Promise<Turn> {
    const id = randomUUID();
    const before = await this.mark();
    this.plan(id, title, prompt);
    // The host reads its plans when it starts.
    await this.host.restart();
    const over = async () => {
      const { runs } = await this.owner.call<{ runs: Array<{ status: string }> }>(`schedules/${id}/runs`);
      return runs.length > 0 && !runs.some((run) => run.status === "queued" || run.status === "running") && (await this.owner.idle());
    };
    await waitUntil(over, TURN_TIMEOUT_MS, () => this.host.output());
    return this.since(before);
  }

  /** The schedules the bot has made. */
  async schedules(): Promise<Array<{ at: string | null; cron: string | null; prompt: string; watch: { command: string } | null }>> {
    return (await this.owner.call<{ tasks: Array<{ at: string | null; cron: string | null; prompt: string; watch: { command: string } | null }> }>("schedules"))
      .tasks;
  }

  private plan(id: string, title: string, prompt: string): void {
    const db = new DatabaseSync(join(this.host.stateDir, "data/yesimbot/state.sqlite"));
    db.exec("PRAGMA busy_timeout = 5000");
    const now = new Date();
    db.prepare(
      `INSERT INTO schedule_tasks (id, type, platform, self_id, channel_id, user_id, title, prompt, purpose, delivery, kind, cron, state, next_run_at, created_at, updated_at)
       SELECT ?, 'direct', 'web', 'bot', 'owner', 'owner', ?, ?, 'heartbeat', 'silent', 'cron', '0 0 1 1 *', 'enabled', ?, ?, ?`,
    ).run(id, title, prompt, now.toISOString(), now.toISOString(), now.toISOString());
    db.close();
  }

  private async mark(): Promise<{ entries: number; replies: number; settled: number }> {
    return { entries: (await this.entries()).length, replies: (await this.owner.botMessages()).length, settled: await this.settled() };
  }

  private async since(mark: { entries: number; replies: number }): Promise<Turn> {
    const steps = (await this.entries())
      .slice(mark.entries)
      .flatMap((entry) => (entry.type === "message" && entry.data.role === "assistant" ? [entry.data.content] : []));
    const wrote = (content: unknown) =>
      typeof content === "string"
        ? content.trim() !== ""
        : Array.isArray(content) && content.some((part: { type: string; text?: string }) => part.type === "text" && part.text?.trim());
    const calls = steps.map((content) =>
      Array.isArray(content)
        ? content.flatMap((part: { type: string; toolName: string; input: Record<string, unknown> }) =>
            part.type === "tool-call" ? [{ name: part.toolName, input: part.input }] : [],
          )
        : [],
    );
    return {
      replies: (await this.owner.botMessages()).slice(mark.replies).map((message) => message.text),
      calls: calls.flat().filter((call) => !SPEAKING.has(call.name)),
      unsent: steps.filter((content, index) => calls[index]!.length === 0 && wrote(content)).length,
    };
  }

  private async settled(): Promise<number> {
    return (await this.entries()).filter((entry) => entry.type === "event" && entry.data.type === "turn.settled").length;
  }

  /** The conversation's journal. */
  private async entries(): Promise<Entry[]> {
    const channels = join(this.host.stateDir, "data/yesimbot/channels");
    const files = (await readdir(channels, { recursive: true }).catch(() => [] as string[])).filter((path) => /sessions\/[^/]+\.jsonl$/.test(path)).sort();
    const texts = await Promise.all(files.map((path) => readFile(join(channels, path), "utf8")));
    return texts.flatMap((text) =>
      text
        .split("\n")
        // The last line may still be being written.
        .slice(0, -1)
        .map((line) => JSON.parse(line) as Entry),
    );
  }
}
