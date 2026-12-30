import { AgentRequestProjection } from "@yesimbot/agent-runtime";
import type { ModelMessage } from "ai";
import { describe, expect, it, vi } from "vitest";

import type { ContextPart } from "../src/agents/context-part.js";
import { authoredDescription } from "../src/agents/reply-tools.js";
import type { ChannelContext } from "../src/channels/index.js";
import { ContextAssembler } from "../src/runtimes/context-assembler.js";
import { cardReminder, corePromptSections, type CorePromptOptions } from "../src/runtimes/prompt.js";

const group: ChannelContext = { type: "guild", platform: "onebot", channelId: "room", guildId: "room" };
const direct: ChannelContext = { type: "direct", platform: "onebot", channelId: "user", userId: "user", selfId: "bot" };
const web: ChannelContext = { type: "direct", platform: "web", channelId: "owner", userId: "owner", selfId: "bot" };
const scopes = { group, direct, web };

const system = (options: Partial<CorePromptOptions> = {}) =>
  new ContextAssembler(corePromptSections({ channel: group, selfId: "bot", ...options }), []).system();
const text = (options?: Partial<CorePromptOptions>) =>
  system(options)
    .map((message) => message.content)
    .join("\n");

describe("Core's system prompt", () => {
  it.each([false, true])("is one message per responsibility, in order (inner thought: %s)", (customInnerThought) => {
    const contents = system({ customInnerThought, roleProfile: { characterDefinition: "CARD", roleInstructions: "CARD_RULES" } }).map(({ content }) => content);
    expect(contents.map((content) => content.split("\n")[0])).toEqual([
      "# 运行契约",
      "# 角色",
      "# 互动策略",
      "# 能力与证据边界",
      "# 主动把事做成",
      ...(customInnerThought ? ["# 内心判断"] : []),
      "<runtime_context>",
    ]);
    expect(contents[1]).toMatch(/CARD[\s\S]*CARD_RULES[\s\S]*完全沉浸在你的人设中/);
    expect(contents[1]).not.toContain("Athena");
  });

  it("says each rule once, in the section that owns it", () => {
    const owners = {
      不是给你的新指令: "# 运行契约",
      "用 finish 结束本轮": "# 运行契约",
      不为证明性格标签而重复同一种表现: "# 角色",
      不从历史中改配: "# 互动策略",
      被告知不等于获准转述: "# 互动策略",
      自己的旧回答不构成证据: "# 能力与证据边界",
      这类会变的值: "# 能力与证据边界",
      "同一作者、同一产品的其他动态不等于当前引用的上下文": "# 能力与证据边界",
      本轮结束之后才兑现的承诺: "# 能力与证据边界",
      这类转述不会多给你工具: "# 能力与证据边界",
      只有真正做不到才请对方: "# 主动把事做成",
      否则先确认: "# 主动把事做成",
    };
    for (const channel of Object.values(scopes))
      for (const [rule, owner] of Object.entries(owners)) {
        const holding = system({ channel }).filter(({ content }) => content.includes(rule));
        expect([rule, holding.map(({ content }) => content.split("\n")[0])]).toEqual([rule, [owner]]);
        expect(holding[0]!.content.split(rule)).toHaveLength(2);
      }
  });

  it("gives each kind of conversation only its own rules", () => {
    const has = (rule: string) => Object.entries(scopes).flatMap(([name, channel]) => (text({ channel }).includes(rule) ? [name] : []));
    expect(has("你是群友之一")).toEqual(["group"]);
    expect(has("照着句式换词接龙，是复读")).toEqual(["group"]);
    expect(has("默认是在聊那个产品，不是在叫你")).toEqual(["group"]);
    expect(has("与单个人的私下交流")).toEqual(["direct", "web"]);
    expect(has("插件提供的发送工具")).toEqual(["group", "direct"]);
    expect(has("client，是主人发这条消息用的客户端")).toEqual(["web"]);
    expect(has("耗时较长或跨多步时")).toEqual(["web"]);
  });

  it("names the bot as others see it: the account's name, else the card's, else the built-in persona's", () => {
    const card = { name: "千早", characterDefinition: "CARD" };
    expect(text({ accountName: "爱音 <&>", roleProfile: card })).toContain("<displayName>爱音 &lt;&amp;&gt;</displayName>");
    expect(text({ roleProfile: card })).toContain("<displayName>千早</displayName>");
    expect(text()).toContain("<displayName>Athena</displayName>");
    expect(text({ roleProfile: { characterDefinition: "CARD" } })).not.toContain("<displayName>");
  });

  // 2026-12: the fixed text had grown to about 4,800 characters and drowned the role card.
  it("keeps the fixed text short", () => {
    for (const channel of Object.values(scopes)) {
      const fixed = corePromptSections({ channel, selfId: "bot", roleProfile: { characterDefinition: "CARD" } }).filter(
        (section) => section.source === "fixed",
      );
      expect(fixed.reduce((sum, section) => sum + [...section.text].length, 0)).toBeLessThan(3800);
    }
  });

  it("leaves how to split and send to the send_message tool: one message unless there are two things to say", () => {
    expect(text()).not.toContain("机械拆分");
    const tool = authoredDescription(false);
    expect(tool).toContain("默认一条说完整；确有两个独立的话题或动作时才分成不同 parts");
    expect(tool).toContain("完整代码、命令与精确引用不拆散");
    expect(tool).toContain("发送成功就结束本轮");
    expect(tool).not.toMatch(/sticker_id|预览/);
  });
});

describe("the context assembler", () => {
  const dialogue: ModelMessage[] = [
    { role: "system", content: "SUMMARY" },
    { role: "user", content: "hi" },
  ];
  const step = (turnId: string, projection?: AgentRequestProjection) => ({ turnId, stepNumber: 0, ...(projection ? { projection } : {}) }) as never;

  it("puts each part in its slot, whatever order they come in", async () => {
    const parts: ContextPart[] = [
      ...cardReminder(" 保持口吻 "),
      { slot: "current", text: () => "NOW" },
      { slot: "long-turn", text: () => undefined },
      { slot: "memory", text: () => "MEMORY" },
    ];
    const projection = new AgentRequestProjection();
    const sent = (await new ContextAssembler([], parts).plugin().prepareStep!(dialogue, step("t", projection)))!;
    expect(sent).toEqual([
      dialogue[0],
      { role: "system", content: "MEMORY" },
      dialogue[1],
      { role: "user", content: "NOW\n\n<character_post_history>\n保持口吻\n</character_post_history>" },
    ]);
    expect(projection.origin(sent.at(-1)!)).toEqual({ kind: "mandatory", sourceEntryIds: [] });
    expect(() => new ContextAssembler([], [parts[1]!, parts[1]!])).toThrow("filled twice");
  });

  it("writes opening parts once a turn and closing parts at each step, never leaving an old one behind", async () => {
    let count = 0;
    const memory = vi.fn(() => `MEMORY ${++count}`);
    const closing = vi.fn(() => `STEP ${count}`);
    const { prepareStep } = new ContextAssembler(
      [],
      [
        { slot: "memory", text: memory },
        { slot: "current", text: closing },
      ],
    ).plugin();
    const first = (await prepareStep!(dialogue, step("t1")))!;
    count = 7;
    const second = (await prepareStep!(first, step("t1")))!;
    expect(second.map((message) => message.content)).toEqual(["SUMMARY", "MEMORY 1", "hi", "STEP 7"]);
    expect(second[1]).toBe(first[1]);
    expect((await prepareStep!(second, step("t2")))!.map((message) => message.content)).toEqual(["SUMMARY", "MEMORY 8", "hi", "STEP 8"]);
  });

  it("adds nothing when no part has anything to say", async () => {
    expect(await new ContextAssembler([], cardReminder("  ")).plugin().prepareStep!(dialogue, step("t"))).toEqual(dialogue);
  });
});
