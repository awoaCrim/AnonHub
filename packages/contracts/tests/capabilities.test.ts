import { expect, it } from "vitest";

import {
  authorizeToolCapability,
  builtinToolCapability,
  deviceToolCapability,
  isReadOnlyTool,
  toolCapabilitySchema,
  type ToolCapability,
} from "../src/index.js";

const scope = (platform = "onebot", kind: "direct" | "group" = "direct") => ({ conversation: { platform, kind } });
const declaration: ToolCapability = { platforms: ["web", "onebot"], executionKind: "read" };

it("requires complete tool declarations and exact adapted platforms", () => {
  for (const capability of [
    undefined,
    {},
    { ...declaration, platforms: ["*"] },
    { ...declaration, executionKind: "unknown" },
    { ...declaration, sensitive: true },
  ]) {
    expect(authorizeToolCapability(scope(), capability as ToolCapability)).toEqual({ allowed: false, reason: "undeclared-tool" });
  }
  expect(authorizeToolCapability(scope(), declaration)).toEqual({ allowed: true });
  expect(authorizeToolCapability(scope("telegram"), declaration)).toEqual({ allowed: false, reason: "unsupported-platform" });
  expect(authorizeToolCapability({ conversation: { platform: "onebot", kind: "invalid" as "direct" } }, declaration).allowed).toBe(false);
});

it("offers every supported tool in every conversation, whoever speaks", () => {
  for (const platform of ["onebot", "web"]) {
    for (const kind of ["direct", "group"] as const) {
      for (const [plugin, name] of [
        ["core", "computer_exec"],
        ["core", "write_file"],
        ["yesimbot-google", "gmail_send"],
        ["yesimbot-xiaoheihe", "xiaoheihe_publish"],
      ]) {
        expect(authorizeToolCapability(scope(platform, kind), builtinToolCapability(plugin, name, platform)).allowed).toBe(true);
      }
    }
  }
});

it("splits tools into read-only and write by their execution kind", () => {
  for (const [plugin, name] of [
    ["yesimbot-google", "gmail"],
    ["core", "read_file"],
    ["yesimbot-xiaoheihe", "xiaoheihe"],
    ["core", "send_message"],
    ["core", "task_create"],
    ["core", "coding_sessions"],
    ["core", "coding_session_read"],
  ])
    expect(isReadOnlyTool(builtinToolCapability(plugin, name))).toBe(true);
  for (const [plugin, name] of [
    ["core", "write_file"],
    ["core", "computer_exec"],
    ["core", "render"],
    ["yesimbot-google", "gmail_send"],
    ["yesimbot-xiaoheihe", "xiaoheihe_publish"],
    ["core", "remember"],
    ["core", "task_agent"],
    ["core", "coding_session_send"],
    ["core", "update_instructions"],
  ])
    expect(isReadOnlyTool(builtinToolCapability(plugin, name))).toBe(false);
  expect(isReadOnlyTool(undefined)).toBe(false);
  expect(isReadOnlyTool(deviceToolCapability("workspace.files", "read", "onebot"))).toBe(true);
  expect(isReadOnlyTool(deviceToolCapability("computer.shell", "exec", "onebot"))).toBe(false);
});

it("keeps settings, coding sessions, AGENTS.md and deleting plans to the main conversation", () => {
  for (const name of ["task_agent", "coding_sessions", "coding_session_read", "coding_session_send", "update_instructions", "schedule_delete"])
    expect(builtinToolCapability("core", name)).toMatchObject({ workers: [] });
});

it("does not let web or extension names bypass platform ownership", () => {
  const qq = builtinToolCapability("yesimbot-onebot-utils", "onebot_create_reaction")!;
  expect(authorizeToolCapability(scope("web"), qq).allowed).toBe(false);
  expect(builtinToolCapability("third-party", "gmail")).toBeUndefined();
  expect(toolCapabilitySchema.safeParse(qq).success).toBe(true);
});

it("retains platform-only contexts and independent copies of built-in declarations", () => {
  const group = builtinToolCapability("yesimbot-onebot-utils", "onebot_set_essence")!;
  expect(authorizeToolCapability(scope(), group).allowed).toBe(false);
  expect(authorizeToolCapability(scope("onebot", "group"), group).allowed).toBe(true);
  (group.platforms as string[]).push("web");
  expect(builtinToolCapability("yesimbot-onebot-utils", "onebot_set_essence")!.platforms).toEqual(["onebot"]);
});

it("keeps what reaches the whole instance to the owner's own conversations", () => {
  for (const [plugin, name, execution] of [
    ["yesimbot-instance-management", "instance_memory_read", "read"],
    ["yesimbot-instance-management", "instance_memory_write", "service"],
    ["yesimbot-console", "read_conversation", "read"],
    ["yesimbot-console", "relay_to_conversation", "service"],
    ["core", "update_instructions", "service"],
    ["core", "update_role_card", "service"],
    ["yesimbot-notification-links", "notification_link", "service"],
    ["core", "coding_sessions", "read"],
    ["core", "coding_session_read", "read"],
    ["core", "coding_session_send", "service"],
  ] as const) {
    const capability = builtinToolCapability(plugin, name, "onebot")!;
    expect(capability.executionKind).toBe(execution);
    expect(authorizeToolCapability({ conversation: { platform: "onebot", kind: "direct", owner: true } }, capability)).toEqual({ allowed: true });
    for (const kind of ["direct", "group"] as const)
      expect(authorizeToolCapability(scope("onebot", kind), capability)).toEqual({ allowed: false, reason: "owner-only" });
    expect(builtinToolCapability("third-party", name)).toBeUndefined();
  }
});

it("declares device operations for the current platform only", () => {
  for (const [capability, method] of [
    ["computer.shell", "exec"],
    ["computer.desktop", "ui"],
    ["workspace.files", "read"],
  ]) {
    const device = deviceToolCapability(capability, method, "onebot");
    expect(authorizeToolCapability(scope("onebot", "group"), device).allowed).toBe(true);
    expect(authorizeToolCapability(scope("web"), device).allowed).toBe(false);
  }
  expect(deviceToolCapability("unknown", "execute", "web")).toBeUndefined();
});

it("opens Xiaoheihe on every platform except as a chat platform of its own", () => {
  expect(builtinToolCapability("yesimbot-xiaoheihe", "xiaoheihe")).toMatchObject({ executionKind: "read" });
  expect(builtinToolCapability("yesimbot-xiaoheihe", "xiaoheihe_publish")).toMatchObject({ executionKind: "service" });
  expect(authorizeToolCapability(scope("xiaoheihe", "direct"), builtinToolCapability("yesimbot-xiaoheihe", "xiaoheihe")!).allowed).toBe(false);
});
