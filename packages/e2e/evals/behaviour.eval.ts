import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { OnebotSend } from "../src/fake-napcat.js";
import type { ModelService } from "../src/host.js";
import { Bot, type Turn } from "./bot.js";
import { SCENARIOS, type Scenario } from "./scenarios.js";

/**
 * How the bot behaves with a real model: every scenario is played several times, each on a new bot, and holds when
 * enough of them pass. It costs model calls, so it runs by hand (`yarn eval`), before a prompt or model change ships.
 *
 * - `EVAL_CONNECTION`: a JSON file with one entry of the model provider's `connections`, one chat model in it.
 * - `EVAL_API_KEY`: its API key.
 * - `EVAL_RUNS`: how often each scenario is played (5).
 * - `EVAL_REPORT`: a JSON file every run is written to, to compare two prompts or models.
 */
const { EVAL_CONNECTION, EVAL_API_KEY = "", EVAL_RUNS = "5", EVAL_REPORT } = process.env;
const RUNS = Number(EVAL_RUNS);
/** The share of runs that must pass; a real model misses now and then. */
const ENOUGH = 0.8;

interface Run {
  readonly passed: boolean;
  readonly error?: string;
  readonly turns: ReadonlyArray<Turn | readonly OnebotSend[]>;
}

const results: Array<{ name: string; runs: Run[] }> = [];

async function play(scenario: Scenario, model: ModelService): Promise<Run> {
  const bot = await Bot.start(model, scenario.card);
  const turns: Array<Turn | readonly OnebotSend[]> = [];
  // Every turn is kept, so a failure can be read afterwards.
  const recorded = new Proxy(bot, {
    get: (target, key: keyof Bot) => {
      const method = target[key] as (...args: unknown[]) => Promise<unknown>;
      return async (...args: unknown[]) => {
        const result = await method.apply(target, args);
        if (key === "say" || key === "heartbeat" || key === "group") turns.push(result as Turn | readonly OnebotSend[]);
        return result;
      };
    },
  });
  try {
    await scenario.play(recorded);
    return { passed: true, turns };
  } catch (error) {
    return { passed: false, error: (error as Error).message, turns };
  } finally {
    await bot.stop();
  }
}

afterAll(async () => {
  for (const { name, runs } of results) process.stdout.write(`${runs.filter((run) => run.passed).length}/${runs.length}  ${name}\n`);
  if (!EVAL_REPORT) return;
  await mkdir(dirname(EVAL_REPORT), { recursive: true });
  await writeFile(EVAL_REPORT, JSON.stringify(results, null, 2));
});

describe("behaviour with a real model", async () => {
  if (!EVAL_CONNECTION) throw new Error("EVAL_CONNECTION is not set");
  const settings = JSON.parse(await readFile(EVAL_CONNECTION, "utf8")) as NonNullable<ModelService["connection"]>["settings"];
  const model: ModelService = { url: "", connection: { settings, apiKey: EVAL_API_KEY } };
  it.concurrent.each(SCENARIOS)("$name", async (scenario) => {
    const runs: Run[] = [];
    results.push({ name: scenario.name, runs });
    for (let run = 0; run < RUNS; run++) runs.push(await play(scenario, model));
    const failures = runs.filter((run) => !run.passed);
    expect(failures.length / RUNS, failures.map((run) => run.error).join("\n\n")).toBeLessThanOrEqual(1 - ENOUGH + Number.EPSILON);
  });
});
