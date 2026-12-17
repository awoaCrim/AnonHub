import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import type { AgentTool } from "@yesimbot/agent-runtime";
import { expect, it } from "vitest";
import { z } from "zod/v4";

import { coreTools } from "../src/pi/tools.js";

// AI SDK closes every object it converts from zod, records too; pi checks a 子 bot's calls against the schema it is
// given, so a tool taking a record (instance_config_write's `config`) was refused every field of it.
it("lets a 子 bot pass any field of a record its tool takes, and still refuses fields a strict object does not have", async () => {
  const tool: AgentTool = {
    name: "write_config",
    description: "",
    inputSchema: z.strictObject({ path: z.string(), config: z.record(z.string(), z.unknown()) }),
    execute: async (input) => input,
  };
  const core = await coreTools("test", { runtimeId: "test", plugins: [], tools: [tool], messages: () => [] });
  try {
    const registration = (core.extension.tools ?? []).find((item) => item.name === "write_config")!;
    const call = (args: object) => validateToolArguments(registration as never, { type: "toolCall", id: "c", name: "write_config", arguments: args } as never);
    expect(call({ path: "a", config: { title: "after", future: { kept: true } } })).toEqual({ path: "a", config: { title: "after", future: { kept: true } } });
    expect(() => call({ path: "a", config: {}, extra: 1 })).toThrow(/extra: unknown field/);
  } finally {
    await core.stop();
  }
});
