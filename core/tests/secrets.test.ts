import type { AgentTool } from "@yesimbot/agent-runtime";
import { describe, expect, it, vi } from "vitest";

import { moduleConfig } from "../src/config.js";
import { conceal, createSecretsPlugin } from "../src/secrets/index.js";

const secrets = [
  { name: "github", note: "GitHub 令牌", value: "ghp_example_token_1234" },
  { name: "db", note: "", value: "pa55-word" },
];

const tool = (name: string, executionKind: "service" | "communication" = "service") => {
  const execute = vi.fn(async (input: unknown) => ({ echoed: input, log: "token ghp_example_token_1234 used; pa55-word" }));
  return { tool: { name, description: name, inputSchema: {}, capability: { platforms: [], executionKind }, execute } as unknown as AgentTool, execute };
};

const wrap = async (tools: AgentTool[], list = secrets) => (await createSecretsPlugin(list).extendTools!(tools, {} as never)) as AgentTool[];

describe("the owner's secrets", () => {
  it("gives a tool the values its arguments name and the model only references back", async () => {
    const shell = tool("bash");
    const [wrapped] = await wrap([shell.tool]);
    const output = await wrapped!.execute(
      { command: "curl -H 'Authorization: token {{secret:github}}' -u u:{{secret:db}}", nested: [{ x: "{{secret:db}}" }] },
      {} as never,
    );
    expect(shell.execute).toHaveBeenCalledWith(
      { command: "curl -H 'Authorization: token ghp_example_token_1234' -u u:pa55-word", nested: [{ x: "pa55-word" }] },
      {},
    );
    expect(JSON.stringify(output)).not.toContain("ghp_example_token_1234");
    expect(JSON.stringify(output)).not.toContain("pa55-word");
    expect(output).toMatchObject({ log: "token {{secret:github}} used; {{secret:db}}" });
  });

  it("runs nothing when a reference names no secret, and says which ones there are", async () => {
    const shell = tool("bash");
    const [wrapped] = await wrap([shell.tool]);
    expect(await wrapped!.execute({ command: "echo {{secret:gitlab}}" }, {} as never)).toMatchObject({
      error: "secret_unknown",
      message: expect.stringContaining("github、db"),
    });
    expect(shell.execute).not.toHaveBeenCalled();
  });

  // A value said in the conversation is out for good: a message keeps the reference as written.
  it("never puts a value into what is said in the conversation", async () => {
    const send = tool("send_message", "communication");
    const [wrapped] = await wrap([send.tool]);
    await wrapped!.execute({ text: "{{secret:github}}" }, {} as never);
    expect(send.execute).toHaveBeenCalledWith({ text: "{{secret:github}}" }, {});
  });

  it("lists the names and what they are for in the prompt, and nothing without secrets", async () => {
    const prompt = String(await createSecretsPlugin(secrets).appendSystemPrompt!({} as never));
    expect(prompt).toContain("{{secret:名称}}");
    expect(prompt).toContain("- github：GitHub 令牌");
    expect(prompt).toContain("- db");
    expect(prompt).not.toContain("pa55-word");
    expect(createSecretsPlugin([]).appendSystemPrompt).toBeUndefined();
  });

  it("conceals inside plain data only, a longer value before one it contains", () => {
    const bytes = new Uint8Array([1, 2]);
    expect(conceal({ a: ["xx-pa55-word-yy"], bytes }, [...secrets, { name: "long", note: "", value: "pa55-word-yy" }])).toEqual({
      a: ["xx-{{secret:long}}"],
      bytes,
    });
  });

  it("takes names once each, in the reference's own alphabet", () => {
    const parse = (items: unknown) => moduleConfig.schema.safeParse({ secrets: items }).success;
    expect(parse([{ name: "github", value: "v" }])).toBe(true);
    expect(parse([{ name: "has space", value: "v" }])).toBe(false);
    expect(
      parse([
        { name: "a", value: "v" },
        { name: "a", value: "w" },
      ]),
    ).toBe(false);
    expect(parse([{ name: "a", value: "" }])).toBe(false);
  });
});
