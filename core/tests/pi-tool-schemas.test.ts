import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type { AgentTool } from "@yesimbot/agent-runtime";
import { expect, it } from "vitest";
import { z } from "zod/v4";

import { coreTools } from "../src/pi/tools.js";
import { COMMAND_DESCRIPTION } from "../src/tools/command-description.js";

// AI SDK closes every object it converts from zod, records too; pi checks a 子 bot's calls against the schema it is
// given, so a tool taking a record (instance_config_write's `config`) was refused every field of it.
it("lets a 子 bot pass any field of a record its tool takes, and still refuses fields a strict object does not have", async () => {
  const tool: AgentTool = {
    name: "write_config",
    description: "",
    inputSchema: z.strictObject({ path: z.string(), config: z.record(z.string(), z.unknown()) }),
    execute: async (input) => input,
  };
  const core = await coreTools("test", { runtimeId: "test", model: "test:model", plugins: [], tools: [tool], messages: () => [] });
  try {
    const registration = (core.extension.tools ?? []).find((item) => item.name === "write_config")!;
    const call = (args: object) => validateToolArguments(registration as never, { type: "toolCall", id: "c", name: "write_config", arguments: args } as never);
    expect(call({ path: "a", config: { title: "after", future: { kept: true } } })).toEqual({ path: "a", config: { title: "after", future: { kept: true } } });
    expect(() => call({ path: "a", config: {}, extra: 1 })).toThrow(/extra: unknown field/);
  } finally {
    await core.stop();
  }
});

// In a script a model left out every optional field: a 子 bot's commands went without a description, and the console
// listed them by their command lines. Another tool's own optional `description` stays optional.
it("requires a command's description of a 子 bot's call, and only of a command", async () => {
  const exec: AgentTool = {
    name: "exec",
    description: "",
    inputSchema: z.strictObject({ description: COMMAND_DESCRIPTION, command: z.string() }),
    execute: async (input) => input,
  };
  const event: AgentTool = {
    name: "event",
    description: "",
    inputSchema: z.strictObject({ title: z.string(), description: z.string().optional() }),
    execute: async (input) => input,
  };
  const core = await coreTools("test", { runtimeId: "test", model: "test:model", plugins: [], tools: [exec, event], messages: () => [] });
  try {
    const call = (name: string, args: object) => {
      const registration = (core.extension.tools ?? []).find((item) => item.name === name)!;
      return validateToolArguments(registration as never, { type: "toolCall", id: "c", name, arguments: args } as never);
    };
    expect(() => call("exec", { command: "ls" })).toThrow(/description/);
    expect(call("exec", { description: "列出文件", command: "ls" })).toEqual({ description: "列出文件", command: "ls" });
    expect(call("event", { title: "会议" })).toEqual({ title: "会议" });
  } finally {
    await core.stop();
  }
});

it("offers a worker the computer's and the files' tools by themselves, and the rest from its scripts", async () => {
  const tool = (name: string, more: Partial<AgentTool> = {}) =>
    ({ name, description: name, inputSchema: z.strictObject({}), execute: async () => ({ ok: true }), ...more }) as AgentTool;
  const tools = [
    ...["computer_exec", "remote_file", "read_file", "write_file", "edit_file", "list_files", "web_search", "mcp__site__query"].map((name) => tool(name)),
    tool("task_report", { terminal: "always" } as never),
  ];
  const core = await coreTools("test", { runtimeId: "test", model: "test:model", plugins: [], tools, messages: () => [] });
  expect(core.direct.map((item) => item.name).sort()).toEqual([
    "computer_exec",
    "edit_file",
    "list_files",
    "read_file",
    "remote_file",
    "task_report",
    "write_file",
  ]);
  // Scripts keep every tool, those included.
  expect(core.tools).toHaveLength(tools.length);
  await core.stop();
});
