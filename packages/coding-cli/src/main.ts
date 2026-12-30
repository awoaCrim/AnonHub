import { readdir, readFile, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { quotaOrNone, type Adapter, type Report } from "./adapter.js";
import { claude } from "./claude/index.js";
import { codex } from "./codex/index.js";
import { muse } from "./muse/index.js";
import { EXIT_CODES, type CodingCli, type Json, type ListArgs, type RunArgs, type ScriptArgs, type ScriptLine, type Timing } from "./protocol.js";

const ADAPTERS: Record<CodingCli, Adapter> = { claude, codex, muse };

const TIMING: Timing = { pollMs: 1500, settleMs: 4000, startGraceMs: 30_000, askSettleMs: 2500 };

const DEFAULT_PAGE = 20;

/** The names Core has given this script on a computer; each version has its own. */
const SCRIPT_NAME = /^yesimbot-coding(-[0-9a-f]{12})?\.mjs$/;

// The client's Node may be Electron run as Node; the CLIs and what they start must not be.
delete process.env.ELECTRON_RUN_AS_NODE;
await main(process.argv[2]!);

async function main(file: string): Promise<void> {
  const args = JSON.parse(await readFile(file, "utf8")) as ScriptArgs;
  // It holds the message that is sent.
  await rm(file);
  try {
    await removeOtherVersions(process.argv[1]!);
    // The exit code is set and the output left to drain: ending the process here could cut its last lines off.
    process.exitCode = args.cmd === "run" ? await run(args, { ...TIMING, ...args }) : await answer(args);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    print(args.cmd === "run" ? { yesimbot: "end", reason: "failed", detail } : { yesimbot: "result", error: "failed", detail });
    process.exitCode = EXIT_CODES.failed;
  }
}

/** A new version is put beside the last one, which nothing starts any more. */
async function removeOtherVersions(script: string): Promise<void> {
  if (!SCRIPT_NAME.test(basename(script))) return;
  const others = (await readdir(dirname(script))).filter((name) => SCRIPT_NAME.test(name) && name !== basename(script));
  await Promise.all(others.map((name) => rm(join(dirname(script), name), { force: true })));
}

async function run(args: RunArgs, timing: Timing): Promise<number> {
  const outcome = await ADAPTERS[args.cli].run(args, timing, reportOf(args.cli));
  print({ yesimbot: "end", ...outcome });
  return EXIT_CODES[outcome.reason];
}

/** The commands with one result. */
async function answer(args: Exclude<ScriptArgs, { cmd: "run" }>): Promise<number> {
  switch (args.cmd) {
    case "list":
      print({ yesimbot: "result", ...(await list(args)) });
      return 0;
    case "read": {
      const page = await ADAPTERS[args.cli].read(args.id, args.before ?? 0, args.limit ?? DEFAULT_PAGE);
      print(page ? { yesimbot: "result", ...page } : { yesimbot: "result", error: "not_found" });
      return page ? 0 : EXIT_CODES.refused;
    }
    case "stop": {
      const result = await ADAPTERS[args.cli].stop(args.id);
      print({ yesimbot: "result", ...result });
      if (result.stopped || result.reason === "not_running") return 0;
      return result.reason === "not_ours" ? EXIT_CODES.refused : EXIT_CODES.failed;
    }
  }
}

async function list({ cli, project }: ListArgs): Promise<Json> {
  const chosen = (Object.keys(ADAPTERS) as CodingCli[]).filter((name) => !cli || name === cli);
  const [sessions, quotas] = await Promise.all([
    Promise.all(chosen.map((name) => ADAPTERS[name].list(project))),
    Promise.all(chosen.map(async (name) => [name, await quotaOrNone(ADAPTERS[name].quota, reportOf(name).diagnostic)] as const)),
  ]);
  return { sessions: sessions.flat().toSorted((a, b) => b.lastActivity - a.lastActivity), quota: Object.fromEntries(quotas) };
}

function reportOf(cli: CodingCli): Report {
  return {
    event: print,
    project: (project) => project && print({ yesimbot: "info", project }),
    waiting: () => print({ yesimbot: "waiting" }),
    sending: () => print({ yesimbot: "sending" }),
    session: (id) => print({ yesimbot: "session", cli, id }),
    ask: (questions) => print({ yesimbot: "ask", questions }),
    info: (cacheExpiresAt, quota) => print({ yesimbot: "info", ...(cacheExpiresAt ? { cacheExpiresAt } : {}), ...(quota ? { quota } : {}) }),
    diagnostic: (text) => print({ yesimbot: "diagnostic", text }),
  };
}

function print(line: ScriptLine | Json): void {
  process.stdout.write(`${JSON.stringify(line)}\n`);
}
