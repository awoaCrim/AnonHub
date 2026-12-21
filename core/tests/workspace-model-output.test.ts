import { expect, it } from "vitest";

import { compactDeviceOutput } from "../src/workspace/model-output.js";

it("turns the device's nested JSON text into one level of JSON and drops bookkeeping", () => {
  const inner = {
    command: "clipboard-set",
    data: {
      action: "clipboard-set",
      disposition: { delivery: "delivered_unverified", retry: "unsafe" },
      steps: [{ label: "clipboard_write", mechanism: "semantic_api", outcome: "succeeded" }],
    },
    ok: true,
    version: "2.6",
  };
  const receipt = {
    status: "succeeded",
    text: JSON.stringify(inner),
    durationMs: 1659,
    width: 1279,
    height: 678,
    screenshot: "截图 1279×678",
    imageMode: "native",
  };
  expect(compactDeviceOutput(receipt)).toEqual({
    status: "succeeded",
    text: {
      command: "clipboard-set",
      data: {
        action: "clipboard-set",
        disposition: { delivery: "delivered_unverified", retry: "unsafe" },
        steps: [{ label: "clipboard_write", outcome: "succeeded" }],
      },
      ok: true,
    },
    width: 1279,
    height: 678,
    screenshot: "截图 1279×678",
  });
});

it("keeps what the model passes back: refs, errors, recovery, non-trivial scale, page text", () => {
  const output = {
    status: "succeeded",
    isError: true,
    recovery: "引用已过期",
    text: JSON.stringify({
      completed: 1,
      failedAt: 1,
      scale: 2,
      results: [{ isError: true, text: JSON.stringify({ ok: false, error: { code: "STALE_REF" } }) }],
    }),
    output: { page: { snapshot: "s1", targetId: "t1", text: '{"not":"parsed"}', elements: ["e0"] } },
  };
  const compact = compactDeviceOutput(output) as typeof output & { text: { results: Array<{ text: unknown }> } };
  expect(compact.text).toEqual({ completed: 1, failedAt: 1, scale: 2, results: [{ isError: true, text: { ok: false, error: { code: "STALE_REF" } } }] });
  expect(compact).toMatchObject({ isError: true, recovery: "引用已过期", output: { page: { snapshot: "s1", targetId: "t1", text: '{"not":"parsed"}' } } });
});

it("leaves plain text and malformed JSON as they are", () => {
  expect(compactDeviceOutput({ text: "windows" })).toEqual({ text: "windows" });
  expect(compactDeviceOutput({ text: "{broken" })).toEqual({ text: "{broken" });
});

it("reads a batch of desktop commands, one JSON line each, as a list", () => {
  const text = [
    JSON.stringify({ command: "clipboard-set", ok: true, version: "2.6" }),
    JSON.stringify({ command: "screenshot", ok: true, version: "2.6" }),
  ].join("\n");
  expect(compactDeviceOutput({ status: "succeeded", text })).toEqual({
    status: "succeeded",
    text: [
      { command: "clipboard-set", ok: true },
      { command: "screenshot", ok: true },
    ],
  });
  expect(compactDeviceOutput({ text: "{ broken\n{ also broken" })).toEqual({ text: "{ broken\n{ also broken" });
});
