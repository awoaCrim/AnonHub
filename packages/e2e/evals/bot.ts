import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { FakeNapcat, type OnebotSend } from "../src/fake-napcat.js";
import { startHost, waitUntil, type Host, type ModelService } from "../src/host.js";
import { WebChatClient } from "../src/web-client.js";

const QQ = { account: "10001", group: "30003" };
/** How long the group's messages wait for the next one. */
const QUIET_SECONDS = 2;

/** A real model thinks, and its service queues. */
const TURN_TIMEOUT_MS = 300_000;

/** One message in the group; `after` is the pause before it, in seconds. */
export interface GroupLine {
  readonly from: { readonly id: string; readonly name: string };
  readonly text: string;
  /** Whom it mentions: the bot, or somebody by ID. */
  readonly at?: "bot" | string;
  readonly after?: number;
}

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
  readonly data: {
    readonly type?: string;
    readonly role?: string;
    readonly content?: unknown;
    readonly inputId?: string;
    readonly inputIds?: readonly string[];
    readonly turnId?: string;
  };
}

const SPEAKING = new Set(["send_message", "finish"]);

/** A freshly started bot with a real model and nothing in its history, and its owner in the web chat. */
export class Bot {
  private constructor(
    private readonly host: Host,
    private readonly owner: WebChatClient,
    private readonly napcat: FakeNapcat,
  ) {}

  /** `card`: the role it plays, a preset of `packages/character-cards`. */
  static async start(model: ModelService, card?: string): Promise<Bot> {
    const role = card && (JSON.parse(await readFile(join(import.meta.dirname, "../../character-cards/src/presets", card, "card.json"), "utf8")) as object);
    // The clock of the machine never keeps a heartbeat from running.
    const host = await startHost({
      model,
      qq: { account: QQ.account },
      allowedChannels: [{ platform: "onebot", channelId: QQ.group }],
      ...(role ? { characterCard: card, files: { [`data/yesimbot/characters/${card}/card.json`]: { ...role, pictures: {} } } } : {}),
      modules: { "yesimbot-message-debounce": { quietSeconds: QUIET_SECONDS } },
      // Every group message reaches the bot, which decides whether to speak.
      core: { heartbeat: { quietStart: "00:00", quietEnd: "00:00" }, replyTriggers: { platforms: ["onebot"], rules: { group: true } } },
    });
    const napcat = await FakeNapcat.connect(host.onebotUrl!, QQ.account);
    await waitUntil(
      () => napcat.calls.some((call) => call.action === "get_login_info"),
      10_000,
      () => host.output(),
    );
    return new Bot(host, await WebChatClient.login(host.url, host.admin.username, host.admin.password), napcat);
  }

  stop(): Promise<void> {
    this.napcat.close();
    return this.host.stop();
  }

  /** These messages come in the group; what the bot sent there until it was done with all of them. */
  async group(lines: readonly GroupLine[]): Promise<readonly OnebotSend[]> {
    const before = this.napcat.sends.length;
    const received = (await this.journal("input.received")).length;
    for (const { from, text, at, after = 0 } of lines) {
      await new Promise((resolve) => setTimeout(resolve, after * 1000));
      this.napcat.groupMessage(QQ.group, from.id, text, { nickname: from.name, ...(at === "bot" ? { atSelf: true } : at ? { at } : {}) });
    }
    const over = async () => {
      const inputs = await this.journal("input.received");
      const taken = new Set((await this.journal("turn.admitted")).flatMap((event) => event.inputIds ?? []));
      const settled = new Set((await this.journal("turn.settled")).map((event) => event.turnId));
      return (
        inputs.length === received + lines.length &&
        inputs.every((event) => taken.has(event.inputId!)) &&
        (await this.journal("turn.admitted")).every((event) => settled.has(event.turnId))
      );
    };
    await waitUntil(over, TURN_TIMEOUT_MS, () => this.host.output());
    return this.napcat.sends.slice(before);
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

  /** Puts a file in the shared workspace, `/home/shared` in the bot's sandbox. */
  async file(name: string, text: string): Promise<void> {
    const shared = join(this.host.stateDir, "data/yesimbot/shared-workspace");
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, name), text);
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
    return (await this.journal("turn.settled")).length;
  }

  private async journal(type: string): Promise<Entry["data"][]> {
    return (await this.entries()).flatMap((entry) => (entry.type === "event" && entry.data.type === type ? [entry.data] : []));
  }

  /** The journal of every conversation. */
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
