import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAgent, createMemoryStorage, createUserMessage } from "@yesimbot/agent-runtime";
import { readRoleCard, readRoleCardPicture } from "@yesimbot/character-cards";
import { blankRoleCardText, ROLE_SETTINGS, type RoleCardPictureKey, type RoleCardText } from "@yesimbot/contracts/role-cards";
import { configForm, contentHash } from "@yesimbot/foundation";
import { asSchema } from "ai";
import type { CharacterBots } from "koishi-plugin-yesimbot/kernel";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Agents } from "../src/agents/index.js";
import { moduleConfig } from "../src/config.js";
import { Roleplay } from "../src/roleplay/roleplay-service.js";
import { ContextAssembler } from "../src/runtimes/context-assembler.js";
import { corePromptSections, type CorePromptOptions } from "../src/runtimes/prompt.js";

const buildSystemPrompt = (options: CorePromptOptions) => new ContextAssembler(corePromptSections(options), []).system();

/** Roleplay as Core builds it: the fake host's Core, the configured card and the base directory. */
class RoleplayPlugin extends Roleplay {
  public constructor(ctx: { yesimbot: ConstructorParameters<typeof Roleplay>[0]; baseDir: string }, config: { characterCard?: string }) {
    super(ctx.yesimbot, () => config.characterCard, ctx.baseDir);
  }
}

/** The fields of the fake host the tests build. */
interface TestHost {
  yesimbot: ConstructorParameters<typeof Roleplay>[0];
  baseDir: string;
}

type AgentToolLike = {
  name: string;
  capability?: unknown;
  inputSchema: unknown;
  execute: (input: Record<string, unknown>, execution: { toolCallId: string; turnId: string; abortSignal: AbortSignal }) => Promise<unknown>;
};

const roots: string[] = [];

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=", "base64");

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1]);

const WEBP = new Uint8Array(Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64"));

async function stateDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "yesimbot-roleplay-"));
  roots.push(root);
  return root;
}

function pictureFile(key: RoleCardPictureKey, bytes: Uint8Array): string {
  const extension = bytes[0] === 0xff ? "jpg" : bytes[0] === 0x89 ? "png" : "webp";
  return `${key}-${contentHash(bytes, { hexLength: 16 })}.${extension}`;
}

/** Writes card `id` under `root` as the console does: card.json and its pictures beside it. */
async function writeCard(root: string, id: string, text: Partial<RoleCardText> = {}, pictures: Partial<Record<RoleCardPictureKey, Uint8Array>> = {}) {
  const dir = join(root, "data/yesimbot/characters", id);
  await mkdir(dir, { recursive: true });
  const files: Partial<Record<RoleCardPictureKey, string>> = {};
  for (const [key, bytes] of Object.entries(pictures) as Array<[RoleCardPictureKey, Uint8Array]>) {
    files[key] = pictureFile(key, bytes);
    await writeFile(join(dir, files[key]), bytes);
  }
  await writeFile(join(dir, "card.json"), JSON.stringify({ ...blankRoleCardText(id[0]!.toUpperCase() + id.slice(1)), ...text, pictures: files }));
  return dir;
}

/** A fake Core whose resources open `assets` and whose `role` reader can be called per conversation. */
function fakeCore(root: string, assets: Record<string, Uint8Array> = {}) {
  const resources = new Map<string, object>();
  const resourcesOf = (channelId: string) =>
    resources.get(channelId) ??
    resources
      .set(channelId, {
        openStrict: async (uri: string) => {
          if (!assets[uri]) throw new Error("resource_not_found");
          return { bytes: assets[uri] };
        },
      })
      .get(channelId)!;
  let reader: { scheme: string; setup: (resources: object, uri: URL) => Promise<unknown> } | undefined;
  const use = vi.fn(() => () => {});
  const useCharacters = vi.fn((_characters: CharacterBots) => () => {});
  const ctx = {
    baseDir: root,
    yesimbot: {
      tasks: { useCharacters },
      agent: { use },
      resource: {
        get: vi.fn(async (scope: { channelId: string }) => resourcesOf(scope.channelId)),
        use: vi.fn((value: typeof reader) => ((reader = value), () => (reader = undefined))),
      },
    },
  } as unknown as TestHost;
  return {
    ctx,
    use,
    useCharacters,
    reader: () => reader,
    open: (channelId: string, uri = "role://self/appearance") => reader!.setup(resourcesOf(channelId), new URL(uri)),
  };
}

const direct = (channelId: string) => ({ type: "direct", platform: "web", selfId: "bot", channelId }) as const;

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("RoleplayPlugin", () => {
  it("keeps the main bot's card out of the settings form: the role page edits it", () => {
    const form = configForm(moduleConfig.schema) as { properties: Record<string, { hidden?: boolean }> };
    expect(form.properties.characterCard?.hidden).toBe(true);
  });

  it("reloads a changed card when the plugin config stays identical", async () => {
    const root = await stateDir();
    await writeCard(root, "athena", { identity: "before edit" });
    const registered: RoleplayPlugin[] = [];
    const disposed = vi.fn();
    const core = {
      tasks: { useCharacters: () => () => {} },
      resource: { get: async () => ({}), use: () => () => {} },
      agent: {
        use: (plugin: RoleplayPlugin) => {
          registered.push(plugin);
          return disposed;
        },
      },
    };
    const start = async () => {
      const roleplay = new Roleplay(core as never, () => "athena", root);
      await roleplay.start();
      return () => roleplay.stop();
    };
    const stop = await start();
    await vi.waitFor(() => expect(registered).toHaveLength(1));
    expect(registered[0]!.resolve()?.characterDefinition).toContain("before edit");
    await writeCard(root, "athena", { identity: "after edit" });
    await (stop as () => unknown)();
    const stopAgain = await start();
    try {
      await vi.waitFor(() => expect(registered).toHaveLength(2));
      expect(disposed).toHaveBeenCalledOnce();
      expect(registered[1]!.resolve()?.characterDefinition).toContain("after edit");
      expect(registered[1]!.resolve()?.characterDefinition).not.toContain("before edit");
    } finally {
      await (stopAgain as () => unknown)();
    }
  });

  it("hands Core one complete card: 角色设定 box by box, then 示例对话, with 回复前提醒 kept for after the history", async () => {
    const root = await stateDir();
    const settings = Object.fromEntries(ROLE_SETTINGS.map(({ key }) => [key, `${key.toUpperCase()}_SENTINEL`]));
    await writeCard(root, "athena", {
      ...settings,
      looks: "",
      nickname: "小雅",
      examples: "对方：你好\n小雅：EXAMPLE_SENTINEL",
      reminder: "REMINDER_SENTINEL",
    });
    const agents = new Agents();
    const ctx = {
      baseDir: root,
      yesimbot: { tasks: { useCharacters: () => () => {} }, resource: { get: async () => ({}), use: () => () => {} }, agent: agents },
    } as unknown as TestHost;
    const plugin = new RoleplayPlugin(ctx, { characterCard: "athena" });
    await plugin.start();
    const scope = direct("user");
    const profile = await agents.resolveRoleProfile(scope);
    const { plugins } = await agents.setup(scope, {} as never, { rolePromptsManaged: true } as never);
    const systemPrompt = vi.fn(() => buildSystemPrompt({ channel: scope, selfId: "bot", roleProfile: profile }));
    const requests: string[] = [];
    const agent = createAgent({
      id: "managed-role",
      plugins,
      systemPrompt,
      storage: createMemoryStorage(),
      maxRetries: 0,
      model: { specificationVersion: "v3", provider: "test", modelId: "test", supportedUrls: {}, doStream: vi.fn() } as never,
      beforeModelRequest: (context) => {
        requests.push(JSON.stringify([context.system, context.messages]));
        throw new Error("Captured request; no provider call needed");
      },
    });
    try {
      await agent.init();
      for (const text of ["first", "second"])
        for await (const _event of agent.run(createUserMessage(text))) {
          /* consume */
        }
      expect(profile?.postHistoryInstructions).toBe("REMINDER_SENTINEL");
      expect(profile?.characterDefinition).toMatch(/^名字：Athena\n自称：小雅\n\n## 身份\nIDENTITY_SENTINEL\n\n## 性格\n/);
      // An empty box is left out.
      expect(profile?.characterDefinition).not.toContain("## 外貌");
      expect(systemPrompt).toHaveBeenCalledOnce();
      expect(requests).toHaveLength(2);
      for (const request of requests) {
        // Core appends 回复前提醒 after the history; it never enters the leading system prompt.
        expect(request).not.toContain("REMINDER_SENTINEL");
        const markers = [...ROLE_SETTINGS.filter(({ key }) => key !== "looks").map(({ key }) => `${key.toUpperCase()}_SENTINEL`), "EXAMPLE_SENTINEL"];
        for (const marker of markers) {
          expect(request.split(marker)).toHaveLength(2);
          expect(request.indexOf(marker)).toBeLessThan(request.indexOf("# 互动策略"));
        }
        const positions = markers.map((marker) => request.indexOf(marker));
        expect(positions).toEqual([...positions].sort((a, b) => a - b));
        expect(request).toContain("以下是说话方式的示例，不是这段对话里发生过的事。");
      }
      expect(plugins[0]?.appendSystemPrompt).toBeUndefined();
      expect(plugins[0]?.prepareStep).toBeUndefined();
    } finally {
      await agent.stop();
      await plugin.stop();
    }
  });

  it("speaks with the default persona when its card cannot be read", async () => {
    const root = await stateDir();
    const broken = await writeCard(root, "athena");
    await writeFile(join(broken, "card.json"), "{");
    const { ctx, use } = fakeCore(root);
    const plugin = new RoleplayPlugin(ctx, { characterCard: "athena" });
    await plugin.start();
    expect(use).not.toHaveBeenCalled();
    expect(plugin.resolve()).toBeUndefined();
    await plugin.stop();
  });

  // User, 2026-12-02: every card is a 普通 bot; the configured one is the main bot.
  it("hands Core every card as a bot, makes and rewrites them from a SOUL.md, and rereads the main one when it was saved", async () => {
    const root = await stateDir();
    await writeCard(root, "rin", { name: "凛", identity: "**高中生**\n吉他手" });
    await writeCard(root, "aoi", { name: "葵" });
    const core = fakeCore(root);
    const plugin = new RoleplayPlugin(core.ctx, { characterCard: "rin" });
    await plugin.start();
    const characters = core.useCharacters.mock.calls.at(-1)![0];
    expect(characters.main).toBe("rin");
    expect(await characters.list()).toMatchObject([
      { id: "aoi", name: "葵", about: "" },
      { id: "rin", name: "凛", about: "高中生" },
    ]);
    const made = await characters.create("小编", "# 身份\n编辑\n\n# 性格\n细致");
    expect((await readRoleCard(root, made.id)).card).toMatchObject({ name: "小编", identity: "编辑", personality: "细致" });
    await characters.write("rin", "# 身份\n大学生");
    expect((await readRoleCard(root, "rin")).card).toMatchObject({ name: "凛", identity: "大学生" });
    // Its reference picture, which is its avatar too; then it goes, but the main one stays.
    await characters.picture(made.id, { bytes: new Uint8Array(PNG), mediaType: "image/png" });
    expect(await readRoleCardPicture(await readRoleCard(root, made.id), "reference")).toMatchObject({ mediaType: "image/png" });
    await expect(characters.remove("rin")).rejects.toThrow();
    await characters.remove(made.id);
    expect((await characters.list()).map((bot) => bot.id)).toEqual(["aoi", "rin"]);
    const before = core.use.mock.calls.length;
    await characters.saved(made.id);
    expect(core.use).toHaveBeenCalledTimes(before);
    await characters.saved("rin");
    expect(core.use).toHaveBeenCalledTimes(before + 1);
    expect(plugin.resolve()?.characterDefinition).toContain("大学生");
    await plugin.stop();
  });

  it("offers the card's 参考图 and 三视图 as role://self/…, read when asked for", async () => {
    const root = await stateDir();
    await writeCard(root, "athena", {}, { reference: JPEG, turnaround: PNG });
    const { ctx, open, reader } = fakeCore(root);
    const plugin = new RoleplayPlugin(ctx, { characterCard: "athena" });
    await plugin.start();
    expect(reader()?.scheme).toBe("role");
    expect(plugin.resolve()?.roleInstructions).toContain("形象参考图 role://self/appearance、三视图 role://self/turnaround");
    await expect(open("anyone")).resolves.toEqual({ bytes: Buffer.from(JPEG), mediaType: "image/jpeg", filename: "appearance.jpg" });
    await expect(open("anyone", "role://self/turnaround")).resolves.toEqual({ bytes: PNG, mediaType: "image/png", filename: "turnaround.png" });
    await expect(open("anyone", "role://self/other")).rejects.toMatchObject({ code: "resource_not_found" });
    await plugin.stop();
    expect(reader()).toBeUndefined();

    // A card without pictures registers no reader.
    const plain = await stateDir();
    await writeCard(plain, "carl");
    const quiet = fakeCore(plain);
    const without = new RoleplayPlugin(quiet.ctx, { characterCard: "carl" });
    await without.start();
    expect(quiet.reader()).toBeUndefined();
    await without.stop();
  });

  it("lets the bot edit its own card's boxes and pictures in a private chat, and the next message uses it", async () => {
    const root = await stateDir();
    const dir = await writeCard(root, "athena", { identity: "旧的身份" }, { reference: JPEG });
    const assets: Record<string, Uint8Array> = { "asset://0123456789abcdef0123456789abcdef": WEBP, "asset://text": new TextEncoder().encode("hello") };
    const { ctx, open, use } = fakeCore(root, assets);
    const plugin = new RoleplayPlugin(ctx, { characterCard: "athena" });
    await plugin.start();
    const toolsOf = async (scope: Parameters<RoleplayPlugin["setup"]>[0]) => {
      const agentPlugin = await plugin.setup(scope, {} as never);
      return ((await (agentPlugin.tools as (runtime: unknown) => Promise<AgentToolLike[]>)?.({})) ?? []) as AgentToolLike[];
    };
    // A write tool: groups get it from the plugin too; Core keeps it out of a group without 允许写工具.
    expect((await toolsOf({ type: "guild", platform: "web", channelId: "group", guildId: "group" } as never)).map((tool) => tool.name)).toContain(
      "update_role_card",
    );
    const owner = await plugin.setup(direct("owner"), {} as never);
    const tool = ((await (owner.tools as (runtime: unknown) => Promise<AgentToolLike[]>)({})) as AgentToolLike[]).find(
      (item) => item.name === "update_role_card",
    )!;
    expect(tool.capability).toMatchObject({ executionKind: "service" });
    const schema = (await asSchema(tool.inputSchema as never).jsonSchema) as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties).sort()).toEqual([...Object.keys(blankRoleCardText()), "reference", "turnaround"].sort());
    const run = (input: Record<string, unknown>) => tool.execute(input, { toolCallId: "call", turnId: "turn", abortSignal: new AbortController().signal });

    await expect(run({ identity: "新的身份", reference: "asset://0123456789abcdef0123456789abcdef" })).resolves.toMatchObject({
      ok: true,
      changed: ["identity", "reference"],
    });
    const saved = await readRoleCard(root, "athena");
    expect(saved.card).toMatchObject({ identity: "新的身份", pictures: { reference: pictureFile("reference", WEBP) } });
    // The replaced picture's file goes with it.
    expect((await readdir(dir)).sort()).toEqual(["card.json", pictureFile("reference", WEBP)].sort());
    // Not re-registered while the turn runs: that would retire its runtime and refuse its replies.
    const registered = use.mock.calls.length;
    expect(plugin.resolve()?.characterDefinition).toContain("旧的身份");
    // Another conversation's turn ending does not reload it; the editing turn's end (done, aborted or failed) does, once.
    const done = { turnId: "turn", status: "done", messages: [] } as never;
    await (await plugin.setup(direct("other"), {} as never)).onTurnFinish?.(done, {} as never);
    expect(use.mock.calls.length).toBe(registered);
    await owner.onTurnFinish?.(done, {} as never);
    expect(use.mock.calls.length).toBe(registered + 1);
    await owner.onTurnFinish?.(done, {} as never);
    expect(use.mock.calls.length).toBe(registered + 1);
    // Reloaded: the next conversation setup speaks with the new card and reads the new picture.
    expect(plugin.resolve()?.characterDefinition).toContain("新的身份");
    await plugin.setup(direct("owner"), {} as never);
    await expect(open("owner")).resolves.toMatchObject({ bytes: Buffer.from(WEBP), mediaType: "image/webp", filename: "appearance.webp" });

    // Nothing to change, a non-picture or a missing one is refused without any change; null removes a picture.
    await expect(run({ identity: "新的身份" })).resolves.toMatchObject({ ok: false, error: { code: "role_card_unchanged" } });
    await expect(run({ turnaround: "asset://text" })).resolves.toMatchObject({ ok: false, error: { code: "role_card_picture_unsupported" } });
    await expect(run({ turnaround: "asset://missing" })).resolves.toMatchObject({ ok: false, error: { code: "role_card_picture_unavailable" } });
    await expect(run({ reference: null })).resolves.toMatchObject({ ok: true, changed: ["reference"] });
    await owner.onTurnFinish?.({ turnId: "turn", status: "aborted", messages: [] } as never, {} as never);
    expect((await readRoleCard(root, "athena")).card.pictures).toEqual({});
    expect(await readdir(dir)).toEqual(["card.json"]);
    await plugin.stop();
  });

  it("does not register a role when stopped while its card is loading", async () => {
    const root = await stateDir();
    await writeCard(root, "athena");
    const dispose = vi.fn();
    const use = vi.fn(() => dispose);
    const ctx = {
      baseDir: root,
      yesimbot: { tasks: { useCharacters: () => () => {} }, resource: { get: async () => ({}), use: () => () => {} }, agent: { use } },
    } as unknown as TestHost;
    const plugin = new RoleplayPlugin(ctx, { characterCard: "athena" });
    const loading = plugin.start();
    await plugin.stop();
    await loading;
    expect(use).not.toHaveBeenCalled();
    // A later deliberate start still works and its registration can be disposed.
    await plugin.start();
    expect(use).toHaveBeenCalledOnce();
    await plugin.stop();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
