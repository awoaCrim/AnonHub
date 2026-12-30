import { expect, it, vi } from "vitest";

import { ComputerActivity } from "../src/computer-activity.js";

it("tracks running, success, exceptions and failed device/shell results without retaining outputs", async () => {
  const activity = new ComputerActivity();
  let finish!: (value: unknown) => void;
  const pending = activity.record(
    "computer_exec",
    { command: "pwd" },
    "device",
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  expect(activity.list()[0]).toMatchObject({ tool: "computer_exec", label: "命令行", summary: "pwd", status: "running", deviceId: "device" });
  finish({ status: "succeeded", output: { exitCode: 0, stdout: "private-result" } });
  await pending;
  expect(activity.list()[0].status).toBe("ok");
  for (const result of [
    { status: "failed" },
    { status: "unknown" },
    { status: "rejected" },
    { status: "succeeded", output: { exitCode: 1 } },
    { isError: true },
    { success: false },
  ]) {
    await activity.record("computer_ui", { actions: [{ type: "click" }] }, "device", () => result);
    expect(activity.list()[0].status).toBe("failed");
  }
  await expect(
    activity.record("computer_browser", { action: "tabs" }, "device", () => {
      throw new Error("secret");
    }),
  ).rejects.toThrow();
  expect(activity.list()[0].status).toBe("failed");
  expect(JSON.stringify(activity.list())).not.toMatch(/private-result|secret|stdout/);
});
it("bounds the ring at 200, orders newest first, filters before limit, and returns detached snapshots", async () => {
  const activity = new ComputerActivity();
  for (let i = 0; i < 210; i++) await activity.record("computer_exec", { command: `echo ${i}` }, i % 2 ? "odd" : "even", () => ({}));
  expect(activity.list(undefined, 100)).toHaveLength(100);
  expect(activity.list("even", 100)).toHaveLength(100);
  expect(activity.list("even", 100).at(-1)?.summary).toBe("echo 10");
  expect(activity.list()[0].summary).toBe("echo 209");
  activity.list()[0].summary = "mutated";
  expect(activity.list()[0].summary).toBe("echo 209");
  expect(new ComputerActivity().list()).toEqual([]);
});
it("shows a command and an address as they were given, on one line of at most 200 characters", async () => {
  const activity = new ComputerActivity();
  const command = "TOKEN=abc curl -H 'Authorization: Bearer def'\nhttps://user:password@example.test/page?key=ghi";
  await activity.record("computer_exec", { command }, "device", () => ({}));
  expect(activity.list()[0].summary).toBe(command.replace("\n", " "));
  await activity.record("computer_exec", { command: "echo " + "word ".repeat(100) }, "device", () => ({}));
  expect(activity.list()[0].summary).toHaveLength(200);
  await activity.record("computer_browser", { action: "navigate", url: "https://example.test/page?key=abc#part" }, "device", () => ({}));
  expect(activity.list()[0].summary).toBe("navigate https://example.test/page?key=abc#part");
});
it("covers all computer tools using only action names, never typed strings, arbitrary fields or screenshots", async () => {
  const activity = new ComputerActivity();
  for (const tool of ["computer_ui", "computer_browser"] as const) {
    await activity.record(
      tool,
      { actions: [{ type: "click" }, { type: "type", text: "private-password" }, { type: "scroll" }], screenshot: "private-base64" },
      "device",
      () => ({}),
    );
    expect(activity.list()[0]).toMatchObject({ tool, summary: "click, type, scroll", status: "ok" });
  }
  await activity.record("computer_ui", { tool: "type_text", args: { text: "private-password" } }, "device", () => ({}));
  expect(activity.list()[0].summary).toBe("type_text");
  await activity.record(
    "computer_ui",
    { tool: "sequence", args: { actions: [{ tool: "clipboard_set", args: { text: "private-password" } }, { tool: "press" }] } },
    "device",
    () => ({}),
  );
  expect(activity.list()[0].summary).toBe("clipboard_set, press");
  await activity.record(
    "computer_browser",
    {
      action: "sequence",
      actions: [
        { action: "fill", ref: "e0", text: "private-password" },
        { action: "press", key: "Enter" },
      ],
    },
    "device",
    () => ({}),
  );
  expect(activity.list()[0].summary).toBe("fill, press");
  expect(JSON.stringify(activity.list())).not.toContain("private-");
});
it("never lets summarizing or status classification change the tool's result or error", async () => {
  const activity = new ComputerActivity();
  const input = Object.defineProperty({}, "command", {
    get() {
      throw new Error("unreadable input");
    },
  });
  const execute = vi.fn(() => ({ status: "succeeded", output: { exitCode: 0 } }));
  await expect(activity.record("computer_exec", input, "device", execute)).resolves.toEqual({ status: "succeeded", output: { exitCode: 0 } });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(activity.list()[0]).toMatchObject({ summary: "", status: "ok" });
  const cyclic: Record<string, unknown> = { status: "succeeded" };
  cyclic.output = cyclic;
  await expect(activity.record("computer_ui", { actions: [] }, "device", () => cyclic)).resolves.toBe(cyclic);
  const error = new Error("tool failure");
  await expect(
    activity.record("computer_exec", { command: "pwd" }, "device", () => {
      throw error;
    }),
  ).rejects.toBe(error);
});

// User, 2026-11-18: the web chat shows its own computer work as it happens.
it("records which conversation and turn an operation came from, and tells listeners when it starts and ends", async () => {
  const activity = new ComputerActivity();
  const seen: string[] = [];
  const stop = activity.subscribe((item) => {
    seen.push(`${item.status}:${item.origin?.channelId}:${item.origin?.turnId}`);
    // A listener holds a copy: changing it never alters the list.
    item.summary = "changed";
  });
  activity.subscribe(() => {
    throw Error("a broken listener never affects the tool");
  });
  await activity.record("computer_browser", { action: "navigate", url: "https://example.com/a" }, "device", () => ({ ok: true }), {
    platform: "web",
    channelId: "owner",
    turnId: "turn-1",
  });
  expect(seen).toEqual(["running:owner:turn-1", "ok:owner:turn-1"]);
  expect(activity.list()[0]).toMatchObject({ origin: { platform: "web", channelId: "owner", turnId: "turn-1" } });
  expect(activity.list()[0].summary).not.toBe("changed");
  stop();
  await activity.record("computer_exec", { command: "pwd" }, "device", () => ({ status: "succeeded" }));
  expect(seen).toHaveLength(2);
  expect(activity.list()[0].origin).toBeUndefined();
});
