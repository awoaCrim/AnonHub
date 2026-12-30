import { LISTED_SESSIONS, page, type Adapter, type Report } from "../adapter.js";
import { now } from "../clock.js";
import { ProgramUnavailable } from "../process.js";
import type { Json, Outcome, SessionMessage, Timing } from "../protocol.js";
import { clip, object, oneLine, sleep, string } from "../values.js";
import { approvals, cancelTurn, chats, history, LoginNeeded, saveFiles, sendMessage, startChat, type Approval, type MuseEvent } from "./cli.js";

/** Events one look at a chat reads: usually more than Muse adds between two looks. */
const LOOK_EVENTS = 50;
/** Events read at once where more is wanted: a page of a chat, a look that a burst has outrun, the files of a turn. */
const PAGE_EVENTS = 200;
/** Muse is asked over the network and works for minutes: it is looked at less often than a CLI on this computer. */
const SLOWER = 3;
/** What it makes (a picture, a file) comes some 20 s after the words that go with it. */
const SETTLE_LONGER = 6;
/** Muse out of reach this long after a message went out: the turn is given up here, and goes on there. */
const LOST_MS = 300_000;

/** The user's own Muse, through `muse-cli`: a session is one of its side chats, and its project is where the files it makes are saved. */
export const muse: Adapter = {
  async list(project) {
    // A side chat belongs to no directory.
    if (project) return [];
    const rows = await chats().catch((error: unknown) => {
      if (error instanceof ProgramUnavailable || error instanceof LoginNeeded) return [];
      throw error;
    });
    return rows
      .toSorted((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, LISTED_SESSIONS)
      .map((chat) => ({ cli: "muse", id: chat.id, name: clip(oneLine(chat.title), 80), project: "", state: "idle", lastActivity: chat.updatedAt }));
  },

  quota: () => Promise.resolve(null),

  async read(id, before, limit) {
    if (!(await chats()).some((chat) => chat.id === id)) return undefined;
    return page((await history(id, PAGE_EVENTS)).flatMap(messageOf), before, limit);
  },

  async stop(id) {
    return (await cancelTurn(id)) ? { stopped: true } : { stopped: false, reason: "not_running", detail: "Muse 在这个会话里没有正在做的事。" };
  },

  async run(args, timing, report) {
    if (!args.message) return { reason: "refused", detail: "Muse 的会话不能只监视，要写发给它的话。" };
    try {
      const chat = args.id ?? (await startChat(args.name));
      report.session(chat);
      report.project(args.project);
      const from = (await history(chat, 1)).at(-1)?.seq ?? 0;
      const earlier = new Set((await approvalsOrNone(report))?.map((item) => item.id));
      report.sending();
      return await follow({ chat, from, earlier, project: args.project, failed: await sending(chat, args.message) }, timing, report);
    } catch (error) {
      if (error instanceof LoginNeeded) return { reason: "failed", detail: error.message };
      throw error;
    }
  },
};

/** Sends it. Why that failed is no proof that it did not arrive: the chat itself tells. */
async function sending(chat: string, message: string): Promise<string | undefined> {
  try {
    await sendMessage(chat, message);
    return undefined;
  } catch (error) {
    if (error instanceof LoginNeeded || error instanceof ProgramUnavailable) throw error;
    return error instanceof Error ? error.message : String(error);
  }
}

interface Turn {
  chat: string;
  /** The newest event before the message was sent. */
  from: number;
  /** What already waited for the owner then: other work of Muse's. */
  earlier: ReadonlySet<string>;
  project: string | undefined;
  failed: string | undefined;
}

/** Looks at the chat until Muse has answered and added nothing for a while. */
async function follow(turn: Turn, timing: Timing, report: Report): Promise<Outcome> {
  const sentAt = now();
  const told = new Map<string, string>();
  const tell = (id: string, event: Json) => {
    const text = JSON.stringify(event);
    if (told.get(id) === text) return;
    told.set(id, text);
    report.event(event);
  };
  const waiting = new Map<string, string>();
  const files = new Set<string>();
  let arrived = false;
  let answered = false;
  let newest = turn.from;
  let changedAt = sentAt;
  let reachedAt = sentAt;
  for (;;) {
    await sleep(timing.pollMs * SLOWER);
    let events: MuseEvent[];
    try {
      events = await history(turn.chat, LOOK_EVENTS);
      // Nothing in it is known: there may be more in between.
      if (events.length >= LOOK_EVENTS && events[0]!.seq > newest) events = await history(turn.chat, PAGE_EVENTS);
      events = events.filter((event) => event.seq > turn.from);
    } catch (error) {
      if (error instanceof LoginNeeded) throw error;
      if (now() - reachedAt < LOST_MS) continue;
      const said = error instanceof Error ? error.message : String(error);
      return { reason: "failed", detail: `连不上 Muse，不知道这一轮做完没有，稍后可以读这个会话看结果：${said}` };
    }
    reachedAt = now();
    arrived ||= events.some((event) => event.name === "message.user");
    if (!arrived) {
      if (now() - sentAt < timing.startGraceMs) continue;
      return { reason: "failed", detail: `Muse 的会话里没有出现这条消息${turn.failed ? `：${turn.failed}` : "。"}` };
    }
    for (const event of events) {
      const row = eventOf(event);
      if (row) tell(row.id, row.event);
      if (row?.event.type === "muse.reply") answered = true;
      if (event.messageId && holdsFiles(event)) files.add(event.messageId);
    }
    const last = events.at(-1)?.seq ?? newest;
    if (last > newest) {
      newest = last;
      changedAt = now();
    }
    const pending = await approvalsOrNone(report);
    if (pending) {
      for (const item of pending) if (!turn.earlier.has(item.id)) waiting.set(item.id, item.title);
      for (const [id, title] of waiting) {
        const open = pending.some((item) => item.id === id);
        tell(id, { type: "muse.approval", id, title, done: !open });
        // While it waits, and just after the owner decided, Muse has more to do.
        if (open) changedAt = now();
      }
    }
    if (!answered || now() - changedAt < timing.settleMs * SETTLE_LONGER) continue;
    if (turn.project) for (const messageId of files) await save(turn.chat, messageId, turn.project, report);
    return { reason: "completed" };
  }
}

/** What waits for the owner; undefined when Muse does not say (an account may not have them), without which the chat goes on. */
async function approvalsOrNone(report: Report): Promise<Approval[] | undefined> {
  try {
    return await approvals(now());
  } catch (error) {
    if (error instanceof LoginNeeded || error instanceof ProgramUnavailable) throw error;
    report.diagnostic(`没有读到 Muse 等待批准的请求：${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

async function save(chat: string, messageId: string, directory: string, report: Report): Promise<void> {
  for (const { file, error } of await saveFiles(chat, messageId, PAGE_EVENTS, directory)) {
    if (file) report.event({ type: "muse.file", path: file });
    if (error) report.diagnostic(`Muse 的一个文件没有存下来：${error}`);
  }
}

/** An event of a chat as this script tells it; undefined for what is not Muse's work on the message. */
function eventOf(event: MuseEvent): { id: string; event: Json } | undefined {
  const { payload } = event;
  const text = string(payload.display_text) ?? string(payload.content);
  if (event.name === "message.assistant") {
    // What Muse says of its own accord names itself as what it answers.
    if (!text || !event.messageId || event.replyTo === event.messageId) return undefined;
    // Without a status it is still being written.
    if (!string(payload.status)) return undefined;
    const note = object(payload.metadata).message_kind === "commentary";
    return { id: event.messageId, event: { type: note ? "muse.note" : "muse.reply", id: event.messageId, text } };
  }
  const id = string(payload.id) ?? event.messageId;
  if (!id) return undefined;
  if (payload.kind === "browser_task") {
    const data = object(payload.data);
    const site = object(data.current_site);
    const state = (string(data.display_state) ?? string(data.status) ?? "").toLowerCase();
    return {
      id,
      event: {
        type: "muse.browser",
        id,
        title: string(site.page_title) ?? text ?? "",
        ...(string(site.domain) ? { url: site.domain } : {}),
        done: /complete|done|finish|fail|error|cancel|stop/.test(state),
        failed: /fail|error/.test(state),
      },
    };
  }
  // A link or a page it made: its words are the link.
  const link = string(payload.fallback_text) ?? text;
  if (link && (payload.kind === "external_link" || payload.kind === "internal_link_action_card" || payload.kind === "space_build_completed"))
    return { id, event: { type: "muse.reply", id, text: link } };
  return undefined;
}

function holdsFiles(event: MuseEvent): boolean {
  if (event.name === "message.user") return false;
  return /sandbox:\/\/|\/media\/raw\//.test(JSON.stringify(event.payload));
}

function messageOf(event: MuseEvent): SessionMessage[] {
  const text = string(event.payload.display_text) ?? string(event.payload.content);
  if (!text) return [];
  if (event.name === "message.user") return [{ role: "user", text }];
  return [{ role: event.name === "message.assistant" ? "assistant" : "tool", text }];
}
