import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { validateContextPolicy } from "../../../scripts/runtime-manager.mjs";
import { contextPolicy, readContextPolicy } from "../src/context-policy.js";

const roots: string[] = [];
afterEach(() => {
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});
function temp() {
  const root = mkdtempSync(join(tmpdir(), "yb-context-"));
  roots.push(root);
  return root;
}
function fixture() {
  const file = join(temp(), "context.json");
  const policy = contextPolicy({ magicContext: { triggerTokens: 120000 } });
  writeFileSync(file, JSON.stringify(policy));
  return { file, policy };
}

it("shares only explicit context fields, and both validators agree", () => {
  const input = {
    archive: { maxKB: 1024 },
    compact: { mode: "compartment", model: "owner:private" },
    magicContext: { enabled: true, triggerTokens: 120000, model: "owner:other" },
    secret: "hidden",
  };
  const policy = contextPolicy(input);
  expect(policy.session).toEqual({ archive: { maxKB: 1024 }, magicContext: { triggerTokens: 120000 }, backgroundCompaction: {} });
  expect(JSON.stringify(policy)).not.toMatch(/owner:|hidden/);
  expect(validateContextPolicy(policy)).toEqual(policy);
  expect(() => contextPolicy({ magicContext: { triggerTokens: NaN } })).toThrow();
  expect(() => validateContextPolicy({ ...policy, secret: "bad" })).toThrow();
  expect(() => validateContextPolicy({ ...policy, session: { ...policy.session, magicContext: { triggerTokens: 120000, model: "owner:key" } } })).toThrow();
});

it("refuses a policy file that carries a key Core no longer reads, and leaves out a whole section it no longer has", () => {
  const h = fixture();
  // A removed section (the background tasks' threshold, the old compaction) is dropped, so either side's version can read it.
  for (const [key, value] of [
    ["taskContext", { triggerTokens: 60000 }],
    ["compact", { mode: "compartment" }],
  ] as const) {
    const old = { ...h.policy, session: { ...h.policy.session, [key]: value } };
    writeFileSync(h.file, JSON.stringify(old));
    expect(readContextPolicy(h.file)).toEqual(h.policy.session);
    expect(validateContextPolicy(old)).toEqual(old);
  }
  const keys = [
    ["magicContext", { enabled: true, triggerTokens: 120000 }],
    ["magicContext", { model: "", triggerTokens: 120000 }],
    ["magicContext", { contextWindow: 147200, triggerTokens: 120000 }],
    ["ownHistoryVerbatim", 4],
  ] as const;
  for (const [key, value] of keys) {
    const old = { ...h.policy, session: { ...h.policy.session, [key]: value } };
    writeFileSync(h.file, JSON.stringify(old));
    expect(() => readContextPolicy(h.file)).toThrow("invalid_context_policy");
    expect(() => validateContextPolicy(old)).toThrow();
  }
});

it("reads a policy file from before a section existed, as that section empty", () => {
  const h = fixture();
  const { magicContext: _added, ...older } = h.policy.session;
  writeFileSync(h.file, JSON.stringify({ version: 1, session: older }));
  expect(readContextPolicy(h.file)).toEqual({ ...older, magicContext: {} });
  writeFileSync(h.file, JSON.stringify({ version: 1, session: older, extra: 1 }));
  expect(() => readContextPolicy(h.file)).toThrow("invalid_context_policy");
});

it("rejects an invalid policy file", () => {
  const h = fixture();
  writeFileSync(h.file, "{}");
  expect(() => readContextPolicy(h.file)).toThrow();
  writeFileSync(h.file, '{"broken":true}');
  expect(() => readContextPolicy(h.file)).toThrow();
});

it("shares only the main bot's two Magic Context thresholds, and only when set", () => {
  const unset = contextPolicy({});
  expect(unset.session.magicContext).toEqual({});
  const definition = JSON.parse(readFileSync(join(__dirname, "../src/shared/context-policy.json"), "utf8"));
  expect(Object.keys(definition)).toEqual(["archive", "magicContext", "backgroundCompaction"]);
  expect(Object.keys(definition.magicContext)).toEqual(["idleTriggerTokens", "triggerTokens"]);
  // Background bots compact by their model's window, by one set of settings for all of them (user, 2026-12-08).
  expect(Object.keys(definition.backgroundCompaction)).toEqual(["reserveTokens", "recentPercent", "idleMinutes", "idlePercent", "lessonsMergeChars"]);
  expect(contextPolicy({ backgroundCompaction: { reserveTokens: 20000 } }).session.backgroundCompaction).toEqual({ reserveTokens: 20000 });
  // A policy from before the section existed stays valid.
  expect(validateContextPolicy({ version: 1, session: { archive: { maxKB: 5120 }, magicContext: {} } })).toBeTruthy();
  expect(contextPolicy({ taskContext: { triggerTokens: 60000 } }).session).not.toHaveProperty("taskContext");
  const set = contextPolicy({ magicContext: { triggerTokens: 14000 } });
  expect(set.session.magicContext).toEqual({ triggerTokens: 14000 });
  expect(validateContextPolicy(set)).toEqual(set);
  for (const invalid of [7999, 14000.5, "14000"]) expect(() => contextPolicy({ magicContext: { triggerTokens: invalid } })).toThrow("invalid_context_policy");
});
