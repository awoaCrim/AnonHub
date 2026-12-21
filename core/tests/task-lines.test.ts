import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { GroupLog } from "../src/tasks/agents.js";
import { transcriptActivity } from "../src/tasks/worker-guard.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function directory() {
  const path = await mkdtemp(join(tmpdir(), "yib-task-lines-"));
  directories.push(path);
  return path;
}

it("logs a group's text whole and reads it back with its id", async () => {
  const log = new GroupLog(await directory());
  const text = "长".repeat(20_000);
  const written = await log.append("g", { agent: "bot", from: "agent", text });
  expect(written.id).toEqual(expect.any(String));
  const [read] = await log.read("g");
  expect(read).toMatchObject({ id: written.id, text });
  await expect(log.read("missing")).resolves.toEqual([]);
});

it("refuses a group log line without an id instead of leaving it out", async () => {
  const root = await directory();
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "g.jsonl"), `${JSON.stringify({ at: 1, agent: "bot", from: "agent", text: "旧行" })}\n`);
  await expect(new GroupLog(root).read("g")).rejects.toMatchObject({ code: "data_invalid" });
});

const entry = (role: string, content: unknown[]) => JSON.stringify({ type: "message", data: { role, content } });

it("reads a transcript whose last line was cut by the process ending, and refuses a damaged one", () => {
  const first = entry("assistant", [{ type: "text", text: "做到一半" }]);
  expect(transcriptActivity(`${first}\n{"type":"mess`).lastWords).toBe("做到一半");
  expect(() => transcriptActivity(`${first}\n{"type":"mess\n${first}\n`)).toThrowError(expect.objectContaining({ code: "data_invalid" }));
});
