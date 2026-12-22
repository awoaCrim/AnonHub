import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type AgentTool } from "@yesimbot/agent-runtime";
import { afterEach, expect, it, vi } from "vitest";

import { type ComputerShell, type ShellJob } from "../src/tasks/executor.js";
import { Tasks } from "../src/tasks/manager.js";
import { waitForTask } from "./helpers/wait.js";

// User, 2026-12-17: a 子 bot has a type (pi, claude, codex) fixed when it is made, and a computer and workspace; the
// main bot hands work to each the same way.
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const origin = { channel: "channel-a", session: "first.jsonl" };
const COMPUTER = "0b0d6c4e-6a53-4d6e-9f3b-2f3a8f0f8a11";
const SESSION = "11111111-aaaa-4bbb-8ccc-222222222222";
const execution = (toolCallId: string) => ({ turnId: `turn-${toolCallId}`, toolCallId, messages: [] }) as never;
const lines = (...events: object[]) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";
const end = (reason: string, detail?: string) => ({ yesimbot: "end", reason, ...(detail ? { detail } : {}) });
const text = (value: string) => ({ type: "assistant", sessionId: SESSION, message: { role: "assistant", content: [{ type: "text", text: value }] } });

/** A computer's shell: each job shows one more line of its script with every read, and ends after the last when it has an exit code. */
class FakeShell implements ComputerShell {
  platform = "linux" as const;
  files = new Map<string, string>();
  commands: string[] = [];
  stopped: string[] = [];
  jobs = new Map<string, { output: Buffer; shown: number; exitCode?: number; stopped?: boolean }>();
  /** What the script prints for the arguments it was given; `exitCode` undefined: it never ends. */
  respond: (args: Record<string, unknown>) => { output: string; exitCode?: number } = () => ({ output: "", exitCode: 0 });
  /** The arguments of every job started, in order. */
  runs: Record<string, unknown>[] = [];
  async has(name: string) {
    return this.files.has(name);
  }
  async write(path: string, text: string) {
    this.files.set(path, text);
  }
  async start(command: string) {
    this.commands.push(command);
    const argsFile = command.split(" ").at(-1)!;
    const args = JSON.parse(this.files.get(argsFile)!) as Record<string, unknown>;
    this.runs.push(args);
    const next = this.respond(args);
    const id = `00000000-0000-4000-8000-${String(this.jobs.size).padStart(12, "0")}`;
    this.jobs.set(id, { output: Buffer.from(next.output), shown: 0, ...(next.exitCode === undefined ? {} : { exitCode: next.exitCode }) });
    return id;
  }
  async read(id: string, offset: number): Promise<ShellJob | undefined> {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    // Up to the next line end beyond what was shown.
    const end = job.output.indexOf("\n", Math.max(job.shown, offset));
    job.shown = end < 0 ? job.output.length : end + 1;
    const done = job.stopped || (job.exitCode !== undefined && job.shown >= job.output.length);
    await new Promise((resolve) => setTimeout(resolve, 5));
    return {
      state: job.stopped ? "stopped" : done ? "exited" : "running",
      ...(done && !job.stopped ? { exitCode: job.exitCode } : {}),
      ...(job.stopped ? { stopReason: "stopped" } : {}),
      output: job.output.subarray(offset, job.shown).toString("utf8"),
      from: offset,
      to: job.shown,
      omitted: 0,
      total: job.output.length,
    };
  }
  async stop(id: string) {
    this.stopped.push(id);
    const job = this.jobs.get(id);
    if (job) job.stopped = true;
  }
}

async function harness() {
  const path = await mkdtemp(join(tmpdir(), "yib-task-cli-bots-"));
  dirs.push(path);
  const shell = new FakeShell();
  const notify = vi.fn(async () => "delivered" as const);
  const prepare = vi.fn(async () => {
    throw new Error("a Claude Code / Codex bot never builds Core's worker");
  });
  const manager = new Tasks(path, {
    prepare,
    computers: async () => [{ id: COMPUTER, name: "工作站", online: true }] as never,
    shell: async (): Promise<ComputerShell> => shell,
    modelChoices: () => ["a:model", "b:model"],
    notify,
    diagnostic: vi.fn(),
    changed: vi.fn(),
  });
  await manager.start();
  const tools = manager.plugin(origin).tools as AgentTool[];
  const named = (name: string) => tools.find((item) => item.name === name)!;
  return { manager, shell, notify, prepare, agent: named("task_agent"), create: named("task_create") };
}

it("makes a Claude Code bot with its computer and workspace, and keeps its type", async () => {
  const h = await harness();
  try {
    expect(await h.agent.execute({ name: "码农", duty: "维护站点", engine: "claude" }, execution("a1"))).toMatchObject({
      error: { code: "task_agent_workspace_required" },
    });
    // No model to choose: it works with the CLI's own.
    expect(
      await h.agent.execute({ name: "码农", duty: "维护站点", engine: "claude", computer: COMPUTER, workspace: "/work/site" }, execution("a2")),
    ).toMatchObject({ name: "码农", engine: "claude", computer: COMPUTER, workspace: "/work/site" });
    expect(await h.agent.execute({ name: "码农", engine: "codex" }, execution("a3"))).toMatchObject({ error: { code: "task_agent_engine_fixed" } });
    expect(await h.agent.execute({ name: "码农", engine: "pi" }, execution("a4"))).toMatchObject({ error: { code: "task_agent_engine_fixed" } });
    expect(await h.agent.execute({ name: "码农", computer: null }, execution("a5"))).toMatchObject({ error: { code: "task_agent_workspace_required" } });
    expect(await h.agent.execute({ name: "码农", engine: "claude", duty: "维护站点和文档" }, execution("a6"))).toMatchObject({
      engine: "claude",
      duty: "维护站点和文档",
    });
    // A pi bot is one without a type.
    expect(await h.agent.execute({ name: "运维", duty: "服务器", engine: "pi", model: "a:model" }, execution("a7"))).not.toHaveProperty("engine");
  } finally {
    await h.manager.stop();
  }
});

it("hands work to a Claude Code bot as a turn of its CLI in its workspace, carrying on its session the next time", async () => {
  const h = await harness();
  h.shell.respond = () => ({ output: lines({ yesimbot: "session", cli: "claude", id: SESSION }, text("首页改好了。"), end("completed")), exitCode: 0 });
  try {
    await h.agent.execute({ name: "码农", duty: "维护站点", persona: "话少。", engine: "claude", computer: COMPUTER, workspace: "/work/site" }, execution("a"));
    const first = (await h.create.execute({ sessionTitle: "工作", agent: "码农", instruction: "改首页标题", timeLimitMinutes: 10 }, execution("c1"))) as {
      id: string;
    };
    await waitForTask(async () => expect((await h.manager.store.get(first.id))?.status).toBe("succeeded"));
    expect(h.shell.runs[0]).toMatchObject({ cmd: "run", cli: "claude", project: "/work/site", name: "码农" });
    // A new session first reads who the bot is.
    expect(h.shell.runs[0]!.message).toContain("你是子 bot「码农」，负责：维护站点");
    expect(h.shell.runs[0]!.message).toContain("话少。");
    expect(String(h.shell.runs[0]!.message).endsWith("改首页标题")).toBe(true);
    const record = (await h.manager.store.get(first.id))!;
    expect(record).toMatchObject({ agent: "码农", coding: { cli: "claude", session: SESSION } });
    // Its report is what it last said.
    expect(record.result).toBe("首页改好了。");
    expect(record).not.toHaveProperty("modelRef");
    await waitForTask(() => expect(h.notify).toHaveBeenCalledTimes(1));
    expect(h.prepare).not.toHaveBeenCalled();

    // Its session keeps the CLI session its rounds run in.
    const session = record.thread!;
    await waitForTask(async () => expect(await h.manager.threads.get(session)).toMatchObject({ cliSession: SESSION }));
    const second = (await h.create.execute({ session, agent: "码农", instruction: "再改页脚", timeLimitMinutes: 10 }, execution("c2"))) as { id: string };
    expect(second.id).not.toBe(first.id);
    await waitForTask(async () => expect((await h.manager.store.get(second.id))?.status).toBe("succeeded"));
    expect(h.shell.runs[1]).toMatchObject({ cmd: "run", cli: "claude", id: SESSION, message: "再改页脚" });

    // Another session starts a CLI session of its own.
    const third = (await h.create.execute({ sessionTitle: "换个思路", agent: "码农", instruction: "换个思路", timeLimitMinutes: 10 }, execution("c3"))) as {
      id: string;
    };
    await waitForTask(async () => expect((await h.manager.store.get(third.id))?.status).toBe("succeeded"));
    expect(h.shell.runs[2]).not.toHaveProperty("id");
    expect(h.shell.runs[2]!.message).toContain("你是子 bot「码农」");
    // More words for a round that ended are the next round of its session.
    const fourth = await h.manager.update(third.id, "补一句", origin.channel);
    expect(fourth).toMatchObject({ thread: (await h.manager.store.get(third.id))!.thread });
    await waitForTask(async () => expect((await h.manager.store.get(fourth.id))?.status).toBe("succeeded"));
    expect(h.shell.runs[3]).toMatchObject({ id: SESSION, message: "补一句" });
  } finally {
    await h.manager.stop();
  }
});

it("answers in a group as a Claude Code bot, telling the group alone and carrying on its session", async () => {
  const h = await harness();
  h.shell.respond = () => ({ output: lines({ yesimbot: "session", cli: "claude", id: SESSION }, text("改好了。"), end("completed")), exitCode: 0 });
  const tell = vi.fn(async (_group: string, _word: { message: { agent: string; text: string } }) => {});
  // What the bot said in the group (the account holder's own words are told too).
  const said = () => tell.mock.calls.filter(([, word]) => word.message.agent === "码农").map(([, word]) => word.message.text);
  h.manager.useGroups({
    get: async () => ({ title: "站点", members: ["码农"] }),
    origin: async () => ({ channel: "group-channel", session: "g.jsonl" }),
    tell,
    leave: async () => {},
  });
  try {
    await h.agent.execute({ name: "码农", duty: "维护站点", engine: "claude", computer: COMPUTER, workspace: "/work/site" }, execution("a"));
    await h.manager.say("g1", "@码农 改首页", "group:1");
    await waitForTask(() => expect(said()).toHaveLength(1));
    expect(said()).toEqual(["改好了。"]);
    expect(h.shell.runs[0]!.message).toContain("改首页");
    await h.manager.say("g1", "@码农 再改页脚", "group:2");
    await waitForTask(() => expect(said()).toHaveLength(2));
    expect(h.shell.runs[1]).toMatchObject({ cli: "claude", id: SESSION });
    expect(h.shell.runs[1]!.message).toContain("再改页脚");
    expect(h.notify).not.toHaveBeenCalled();
  } finally {
    await h.manager.stop();
  }
});
