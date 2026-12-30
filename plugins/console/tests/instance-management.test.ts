import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { authorizeToolCapability } from "@yesimbot/contracts";
import { AppError, defineModuleConfig, registerSecret } from "@yesimbot/foundation";
import { backgroundProfile, CONVERSATION_PROFILE, SKILL_ERRORS } from "koishi-plugin-yesimbot/kernel";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod/v4";

import { BotGroups } from "../src/bot-groups.js";
import { ConfigStore } from "../src/config/store.js";
import type { InstalledPackage } from "../src/host.js";
import { createInstanceTools, installInstanceManagement } from "../src/instance-management.js";
import { ModelSettingsStore, SettingsError } from "../src/model-settings.js";
import { webChatContext } from "../src/webui/chat-bot.js";
import { fakeHost } from "./fixtures/fake-host.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
});

async function fixture() {
  const ctx = fakeHost();
  const config = {
    plugins: {
      "yesimbot:main": {
        basePath: "host-only",
        logLevel: 2,
        session: { compact: { enabled: true } },
        password: "saved-secret",
        future: { retained: true },
      },
      "yesimbot-usage:local": { password: "saved-secret", future: { retained: true } },
      "yesimbot-google:google": { clientId: "shared-app", clientSecret: "shared-secret", redirectUri: "https://console.test/callback", password: "own-secret" },
      "yesimbot-mcp-client:mcp": { mcpServers: { native: { command: "/host/bin/tool", env: { SECRET: "native-secret" } } } },
      "yesimbot-model-provider:models": { apiKey: "host-model-key" },
      "http:host": { password: "infrastructure-secret" },
      "yesimbot-console:admin": { admin: { enabled: true } },
      "native-operator-plugin:private": { password: "operator-secret" },
    },
  };
  const shape = defineModuleConfig(
    "instance-fixture",
    z.looseObject({
      basePath: z.string().optional(),
      logLevel: z.number().optional(),
      session: z.any().optional(),
      password: z.string().optional().meta({ secret: true }),
      future: z.any().optional(),
      clientId: z.string().optional(),
      clientSecret: z.string().optional().meta({ secret: true }),
      redirectUri: z.string().optional(),
      mcpServers: z
        .record(
          z.string(),
          z.object({
            type: z.string().optional(),
            command: z.string().optional(),
            url: z.string().optional(),
            env: z.union([z.record(z.string(), z.string()), z.string()]).optional(),
            headers: z.union([z.record(z.string(), z.string()), z.string()]).optional(),
          }),
        )
        .optional(),
    }),
  );
  const loader = {
    config,
    entry: ctx,
    writable: true,
    isTruthyLike: () => true,
    resolve: vi.fn(async () => ({ moduleConfig: shape })),
    reload: vi.fn(async () => ({ isActive: true })),
    unload: vi.fn(),
    writeConfig: vi.fn(async () => {}),
  };
  Object.assign(ctx, { loader });
  const use = vi.fn(() => vi.fn());
  // The owner's message reaches a stub messenger: only the authentication it carries matters here.
  const core = { agent: { use }, identity: {}, config: { allowedChannels: [] }, messenger: { accept: vi.fn(async () => {}) } };
  Object.assign(ctx, { yesimbot: core });
  const bot = ctx.openWebChat(() => {});
  await bot.receive("owner", "hello", "message", Date.now(), "", [], () => true);
  const host = ctx;
  const store = new ConfigStore(host, { selfService: true });
  const extensions = { list: vi.fn((): InstalledPackage[] => []), install: vi.fn((name: unknown) => ({ name: String(name) })), remove: vi.fn(async () => {}) };
  Object.assign(ctx, { extensions });
  const logSecrets = new Set<string>();
  const directory = await mkdtemp(join(tmpdir(), "yib-instance-groups-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const groupsChanged = vi.fn();
  const forget = vi.fn(async () => {});
  const groups = new BotGroups(join(directory, "groups.json"), { now: () => 1000 }, groupsChanged, forget, async () => "主角");
  const tools = (role: "main" | "task" | "schedule" = "task") =>
    createInstanceTools(host, store, {
      scope: webChatContext,
      bot,
      profile: role === "main" ? CONVERSATION_PROFILE : backgroundProfile(role, false),
      logSecrets,
      groups,
    });
  const call = (name: string, value: unknown = {}, role: "main" | "service" = "service") =>
    tools(role)
      .find((tool) => tool.name === name)!
      .execute(value, {} as never);
  return {
    ctx,
    host,
    core,
    config,
    loader,
    bot,
    store,
    extensions,
    logSecrets,
    groups,
    groupsChanged,
    forget,
    tools,
    call,
    use,
  };
}

it("registers the same instance service for every role, with writes for the main agent and every task", async () => {
  const f = await fixture();
  installInstanceManagement(f.host, f.logSecrets, f.groups, false);
  const plugin = f.use.mock.calls[0][0] as never as { setup: Function };
  const main = plugin.setup(webChatContext, f.bot, { profile: CONVERSATION_PROFILE });
  const worker = plugin.setup(webChatContext, f.bot, { profile: backgroundProfile("task", false) });
  const writes = ["instance_config_write", "instance_extension_write", "instance_mcp_script_install", "instance_task_control"];
  // Like Muse, the main agent makes simple instance changes itself; a task may too, whatever its work.
  for (const role of [main, worker]) expect(role.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(writes));
  expect(main.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["instance_config_read", "instance_tasks", "instance_connections"]));
  expect(worker.tools.map((tool) => tool.name)).toContain("instance_tasks");
  // Schedules have one set of tools, schedule_*, never a second one here.
  for (const role of [main, worker]) expect(role.tools.some((tool) => tool.name.startsWith("instance_schedule"))).toBe(false);
  expect(worker.tools.every((tool) => tool.capability.platforms.includes("web"))).toBe(true);
  // Its rules are a skill, read when instance work comes up; the tools come with it.
  expect(main.appendSystemPrompt).toBeUndefined();
  expect(main.skills).toEqual([
    expect.objectContaining({
      name: "instance-admin",
      instructions: expect.stringContaining("moderationGroups"),
      tools: main.tools.map((tool) => tool.name).filter((name) => name !== "instance_model_switch"),
    }),
  ]);
  // Switching a failing model is there without the skill, for the main bot alone.
  expect(main.tools.map((tool) => tool.name)).toContain("instance_model_switch");
  expect(worker.tools.map((tool) => tool.name)).not.toContain("instance_model_switch");
  // Every one reaches the whole instance: Core offers them in the owner's own conversations, on any platform, and nowhere else.
  for (const tool of main.tools) {
    const allowed = (scope: object) => authorizeToolCapability({ conversation: scope as never }, tool.capability).allowed;
    expect(allowed({ platform: "onebot", kind: "direct", owner: true })).toBe(true);
    expect(allowed({ platform: "onebot", kind: "direct" })).toBe(false);
    expect(allowed({ platform: "onebot", kind: "group" })).toBe(false);
  }
});

it("never lets the bot change whom it takes for its owner", async () => {
  const f = await fixture();
  const path = "yesimbot:main";
  const { revision, config } = (await f.call("instance_config_read", { action: "read", path })) as { revision: string; config: Record<string, unknown> };
  const write = (next: object) => f.call("instance_config_write", { action: "update", path, revision, config: next });
  expect(await write({ ...config, ownerAccounts: [{ platform: "onebot", userId: "10002" }] })).toEqual({ error: "owner_accounts_console_only" });
  expect(f.loader.writeConfig).not.toHaveBeenCalled();
});

it("reads projected schemas and masked config while preserving fields and rejecting stale revisions or host changes", async () => {
  const f = await fixture();
  const read = await f.call("instance_config_read", { action: "read", path: "yesimbot:main" });
  expect(read.config).toEqual({ password: { $secret: true, sourcePath: ["password"] }, future: { retained: true } });
  expect(read.conversation).toMatch(/^(guild|channel|direct)-/);
  expect(JSON.stringify(read.schema)).not.toContain("basePath");
  const result = await f.call("instance_config_write", {
    action: "update",
    path: "yesimbot:main",
    revision: read.revision,
    config: { ...read.config, password: "new-secret" },
  });
  expect(result.revision).toMatch(/^[a-f0-9]{64}$/);
  expect(f.config.plugins["yesimbot:main"]).toEqual({
    basePath: "host-only",
    logLevel: 2,
    session: { compact: { enabled: true } },
    password: "new-secret",
    future: { retained: true },
  });
  expect(f.logSecrets.has("new-secret")).toBe(true);
  expect(await f.call("instance_config_write", { action: "update", path: "yesimbot:main", revision: read.revision, config: read.config })).toMatchObject({
    error: "config_changed",
    status: 409,
  });
  expect(
    await f.call("instance_config_write", {
      action: "update",
      path: "yesimbot:main",
      revision: f.store.revision(),
      config: { ...read.config, basePath: "/other-instance" },
    }),
  ).toMatchObject({ error: "locked", status: 403 });
  expect(
    await f.call("instance_config_write", { action: "update", tenantId: "another-instance", path: "yesimbot:main", revision: f.store.revision(), config: {} }),
  ).toEqual({
    error: "invalid_instance_request",
  });
  expect(f.loader.writeConfig).toHaveBeenCalledTimes(1);
});

it("switches the background model in one call: the list first, then the bots and tasks on it", async () => {
  const f = await fixture();
  const switchModel = vi.fn(async () => ({ bots: ["运维"], tasks: ["task"] }));
  Object.assign(f.core, { tasks: { models: () => ["p:a", "p:b"], switchModel } });
  const prefer = vi.spyOn(ModelSettingsStore.prototype, "preferTaskModel").mockResolvedValue(["p:b", "p:a"]);
  expect(await f.call("instance_model_switch", { from: "p:a", to: "p:b" }, "main")).toEqual({ models: ["p:b", "p:a"], bots: ["运维"], tasks: ["task"] });
  expect(prefer).toHaveBeenCalledWith("p:a", "p:b");
  expect(switchModel).toHaveBeenCalledWith("p:a", "p:b");
  // A model that is not offered is refused with the ones that are, and settings that refuse move nothing.
  expect(await f.call("instance_model_switch", { from: "p:a", to: "p:c" }, "main")).toEqual({ error: "task_model_not_allowed", models: ["p:a", "p:b"] });
  prefer.mockRejectedValue(new SettingsError(400, "当前配置不可写。"));
  expect(await f.call("instance_model_switch", { from: "p:a", to: "p:b" }, "main")).toEqual({ error: "model_settings_refused", reason: "当前配置不可写。" });
  expect(switchModel).toHaveBeenCalledTimes(1);
});

// Production, 2026-12: why a tool or server failed was in the host's log, which only a human could read.
it("reads the host's kept log for the bot with the instance's secrets masked, except on a hosted member instance", async () => {
  const f = await fixture();
  const readLogs = vi.fn(async () => [
    {
      time: "2026-12-21T08:00:00.000Z",
      level: "warn",
      scope: "yesimbot.mcp-client",
      event: "server.connect_failed",
      server: "docs",
      detail: 'token say"secret refused',
    },
  ]);
  Object.assign(f.host, { readLogs });
  f.logSecrets.add('say"secret');
  const logs = f.tools().find((tool) => tool.name === "instance_logs")!;
  const output = await logs.execute({ since: "2026-12-21T07:00:00Z", level: "warn", scope: "yesimbot.mcp-client" }, {} as never);
  expect(readLogs).toHaveBeenCalledWith({ since: Date.parse("2026-12-21T07:00:00Z"), level: "warn", scope: "yesimbot.mcp-client" });
  expect(output).toMatchObject({ records: [{ event: "server.connect_failed", server: "docs" }] });
  expect(JSON.stringify(output)).not.toContain("secret refused");
  expect(await logs.execute({ since: "yesterday" }, {} as never)).toMatchObject({ error: "invalid_instance_request" });
  const member = createInstanceTools(f.host, f.store, {
    scope: webChatContext,
    bot: f.bot,
    profile: CONVERSATION_PROFILE,
    logSecrets: f.logSecrets,
    groups: f.groups,
    tenant: true,
  });
  expect(member.some((tool) => tool.name === "instance_logs")).toBe(false);
  // The server is the owner's: a hosted member instance has no shell on it.
  expect(member.some((tool) => tool.name === "instance_shell")).toBe(false);
});

it("keeps infrastructure and shared Google app settings outside self-service edits", async () => {
  const f = await fixture();
  const snapshot = await f.call("instance_config_read", { action: "list" });
  expect(snapshot.tree.map((entry) => String(entry.path).split(":")[0])).not.toContain("http");
  expect(snapshot.tree.map((entry) => String(entry.path).split(":")[0])).not.toContain("native-operator-plugin");
  // Each module by its path and state: no repeated key/name/label, no flags that are false.
  for (const entry of snapshot.tree) expect(Object.keys(entry).filter((key) => ["key", "name", "enabled", "group"].includes(key))).toEqual([]);
  expect(await f.call("instance_config_read", { action: "read", path: "http:host" })).toMatchObject({ error: "not_found" });
  expect(await f.call("instance_config_read", { action: "read", path: "yesimbot-model-provider:models" })).toMatchObject({ error: "locked" });
  expect(await f.call("instance_config_read", { action: "read", path: "native-operator-plugin:private" })).toMatchObject({ error: "not_permitted" });
  for (const [path, field, value] of [["yesimbot-google:google", "clientId", "other-app"]] as const) {
    const read = await f.call("instance_config_read", { action: "read", path });
    expect(read.config[field]).toBeUndefined();
    expect(
      await f.call("instance_config_write", { action: "update", path, revision: read.revision, config: { ...read.config, [field]: value } }),
    ).toMatchObject({
      error: "locked",
    });
  }
  expect(f.loader.writeConfig).not.toHaveBeenCalled();
});

// The bot could not add an MCP server it had built; stdio servers are included.
it("lets the bot manage MCP servers while their env and header values stay hidden from it", async () => {
  const f = await fixture();
  const read = await f.call("instance_config_read", { action: "read", path: "yesimbot-mcp-client:mcp" });
  // env may be one text block, so it is hidden as a whole; passing the marker back keeps it.
  expect(read.config.mcpServers.native).toEqual({ command: "/host/bin/tool", env: { $secret: true, sourcePath: ["mcpServers", "native", "env"] } });
  expect(JSON.stringify(read)).not.toContain("native-secret");
  const config = {
    mcpServers: {
      ...read.config.mcpServers,
      fxtwitter: { type: "stdio", command: "node", env: { TOKEN: "new-token" } },
      remote: { type: "http", url: "https://mcp.example.test/mcp", headers: "Authorization: Bearer remote-token" },
    },
  };
  expect(
    await f.call("instance_config_write", { action: "update", path: "yesimbot-mcp-client:mcp", revision: read.revision, config }, "main"),
  ).not.toHaveProperty("error");
  expect(f.config.plugins["yesimbot-mcp-client:mcp"]).toEqual({
    mcpServers: {
      native: { command: "/host/bin/tool", env: { SECRET: "native-secret" } },
      fxtwitter: { type: "stdio", command: "node", env: { TOKEN: "new-token" } },
      remote: { type: "http", url: "https://mcp.example.test/mcp", headers: "Authorization: Bearer remote-token" },
    },
  });
  // New credentials are scrubbed from the logs like any other secret.
  expect([...f.logSecrets]).toEqual(expect.arrayContaining(["new-token", "Authorization: Bearer remote-token"]));
  const again = await f.call("instance_config_read", { action: "read", path: "yesimbot-mcp-client:mcp" });
  expect(JSON.stringify(again)).not.toMatch(/new-token|remote-token|native-secret/);
});

// User, 2026-11-19: the bot sets MCP up by itself; scripts it wrote on its computer run in the main program.
it("copies an MCP script from the conversation's computer into this instance and answers the stdio entry that runs it", async () => {
  const f = await fixture();
  const base = await mkdtemp(join(tmpdir(), "yesimbot-mcp-"));
  cleanup.push(() => rm(base, { recursive: true, force: true }));
  f.ctx.baseDir = base;
  const script = "#!/usr/bin/env node\nconsole.log('mcp');\n";
  const invoke = vi.fn(async (_device: string, request: { input: { path: string } }) =>
    request.input.path === "fxtwitter-mcp.mjs"
      ? { status: "succeeded", output: { data: Buffer.from(script).toString("base64") } }
      : { status: "rejected", code: "not_found" },
  );
  Object.assign(f.core, { devices: { workspaceDevice: () => "computer-1", invoke } });
  const install = (value: unknown) =>
    f
      .tools("main")
      .find((tool) => tool.name === "instance_mcp_script_install")!
      .execute(value, { messages: [], abortSignal: new AbortController().signal } as never);

  const result = await install({ path: "fxtwitter-mcp.mjs" });
  const target = join(base, "mcp", "fxtwitter-mcp.mjs");
  expect(result).toMatchObject({ path: target, replaced: false, stdio: { type: "stdio", command: "node", args: [target] } });
  expect(await readFile(target, "utf8")).toBe(script);
  expect((await stat(target)).mode & 0o777).toBe(0o600);
  expect(invoke).toHaveBeenCalledWith(
    "computer-1",
    expect.objectContaining({ capability: "workspace.files", method: "read", input: { path: "fxtwitter-mcp.mjs" } }),
    expect.anything(),
  );
  expect(await install({ path: "fxtwitter-mcp.mjs" })).toMatchObject({ replaced: true });

  // The computer's own refusal comes back; names stay inside the MCP directory and Node-only.
  expect(await install({ path: "missing.mjs" })).toEqual({ error: "mcp_script_read_failed", computer: { status: "rejected", code: "not_found" } });
  for (const name of ["../escape.mjs", "tool.py", ".hidden.mjs", "a/b.mjs"])
    expect(await install({ path: "fxtwitter-mcp.mjs", name })).toEqual({ error: "invalid_mcp_script_name" });
  Object.assign(f.core, { devices: { workspaceDevice: () => undefined, invoke } });
  expect(await install({ path: "fxtwitter-mcp.mjs" })).toEqual({ error: "mcp_computer_unavailable" });
  expect(f.tools("task").map((tool) => tool.name)).toContain("instance_mcp_script_install");
});

// Production, 2026-12: skills were the owner's to write on the server; the bot could not keep a way of working.
it("lets the bot write, list and delete the instance's skills, saying why a skill was refused", async () => {
  const f = await fixture();
  const base = await mkdtemp(join(tmpdir(), "yesimbot-skills-"));
  cleanup.push(() => rm(base, { recursive: true, force: true }));
  f.ctx.baseDir = base;
  // Core's own Skills is tested in core; here, what the tools make of its answers.
  const kept = new Map<string, { name: string; description: string; file: string; directory: string }>();
  const skills = {
    list: () => [...kept.values()],
    write: async (skill: { name: string; description: string }) => {
      if (!/^[a-z-]+$/.test(skill.name))
        throw new AppError(SKILL_ERRORS.skill_invalid, { effect: "none", detail: "name must be lowercase a-z, 0-9 and single hyphens" });
      const file = join(base, "skills", skill.name, "SKILL.md");
      kept.set(skill.name, { name: skill.name, description: skill.description, file, directory: join(base, "skills", skill.name) });
      return { file, replaced: false };
    },
    remove: async (name: string) => {
      if (!kept.delete(name)) throw new AppError(SKILL_ERRORS.skill_unknown, { effect: "none" });
    },
  };
  Object.assign(f.core, { skills });
  const call = (name: string, value: unknown) =>
    f
      .tools("main")
      .find((tool) => tool.name === name)!
      .execute(value, { messages: [], abortSignal: new AbortController().signal } as never);

  expect(await call("instance_skill_write", { name: "daily-brief", description: "早报怎么做", content: "# 早报" })).toEqual({
    name: "daily-brief",
    path: join("skills", "daily-brief", "SKILL.md"),
    replaced: false,
  });
  expect(await call("instance_skills", {})).toEqual({
    skills: [{ name: "daily-brief", description: "早报怎么做", path: join("skills", "daily-brief", "SKILL.md") }],
  });
  expect(await call("instance_skill_write", { name: "Daily", description: "早报", content: "x" })).toEqual({
    error: "skill_invalid",
    reason: "name must be lowercase a-z, 0-9 and single hyphens",
  });
  expect(await call("instance_skill_delete", { name: "daily-brief" })).toEqual({ name: "daily-brief", deleted: true });
  expect(await call("instance_skill_delete", { name: "daily-brief" })).toEqual({ error: "skill_unknown" });
  expect(f.tools("task").map((tool) => tool.name)).toEqual(expect.arrayContaining(["instance_skills", "instance_skill_write", "instance_skill_delete"]));
});

// The bot keeps its MCP servers going itself: dependencies, scripts and processes on the server.
it("runs a shell command on the server for the bot, masking secrets and ending it with the turn", async () => {
  const f = await fixture();
  const base = await mkdtemp(join(tmpdir(), "yesimbot-shell-"));
  cleanup.push(() => rm(base, { recursive: true, force: true }));
  f.ctx.baseDir = base;
  await mkdir(join(base, "mcp", "bin"), { recursive: true });
  await writeFile(join(base, "mcp", "bin", "own-tool"), "#!/bin/sh\necho own tool\n", { mode: 0o755 });
  registerSecret("shell-secret-value");
  const shell = (value: unknown, signal = new AbortController().signal) =>
    f
      .tools("main")
      .find((tool) => tool.name === "instance_shell")!
      .execute(value, { messages: [], abortSignal: signal } as never);

  expect(await shell({ command: "pwd; echo out; echo err >&2; echo shell-secret-value; own-tool; exit 3", cwd: "mcp" })).toEqual({
    exitCode: 3,
    output: `${await realpath(join(base, "mcp"))}\nout\nerr\n[redacted]\nown tool\n`,
  });
  const turn = new AbortController();
  const running = shell({ command: "sleep 30 & wait" }, turn.signal);
  await new Promise((resolve) => setTimeout(resolve, 100));
  turn.abort();
  expect(await running).toMatchObject({ exitCode: null, signal: "SIGTERM" });
  expect(f.tools("task").map((tool) => tool.name)).toContain("instance_shell");
});

// Production, 2026-12: the bot could install a script but not take back one already there, so it could not fix it.
it("lists the instance's MCP scripts and copies one to the conversation's computer to be fixed there", async () => {
  const f = await fixture();
  const base = await mkdtemp(join(tmpdir(), "yesimbot-mcp-"));
  cleanup.push(() => rm(base, { recursive: true, force: true }));
  f.ctx.baseDir = base;
  const script = "#!/usr/bin/env node\nconsole.log('qqdocs');\n";
  await mkdir(join(base, "mcp", "poe2brain"), { recursive: true });
  await writeFile(join(base, "mcp", "qqdocs-mcp.mjs"), script);
  await writeFile(join(base, "mcp", "telegram.env"), "SECRET=1");
  const invoke = vi.fn(async () => ({ status: "succeeded", output: {} }));
  Object.assign(f.core, { devices: { workspaceDevice: () => "computer-1", invoke } });
  const exported = (value: unknown) =>
    f
      .tools("task")
      .find((tool) => tool.name === "instance_mcp_script_export")!
      .execute(value, { messages: [], abortSignal: new AbortController().signal } as never);

  expect(await exported({})).toEqual({ scripts: [{ name: "qqdocs-mcp.mjs", bytes: script.length, modified: expect.any(String) }] });
  expect(await exported({ name: "qqdocs-mcp.mjs", path: "work/qqdocs-mcp.mjs" })).toEqual({
    name: "qqdocs-mcp.mjs",
    path: "work/qqdocs-mcp.mjs",
    bytes: script.length,
  });
  expect(invoke).toHaveBeenCalledWith(
    "computer-1",
    expect.objectContaining({
      capability: "workspace.files",
      method: "write",
      input: { path: "work/qqdocs-mcp.mjs", data: Buffer.from(script).toString("base64") },
    }),
    expect.anything(),
  );
  // Only the directory's Node scripts: nothing else there, nothing outside it.
  expect(await exported({ name: "telegram.env" })).toEqual({ error: "invalid_mcp_script_name" });
  expect(await exported({ name: "../config.mjs" })).toEqual({ error: "invalid_mcp_script_name" });
  expect(await exported({ name: "missing.mjs" })).toEqual({ error: "mcp_script_missing" });
});

it("restores the previous configuration when an apply fails and never reads unschematized secrets", async () => {
  const f = await fixture();
  const before = structuredClone(f.config);
  const read = await f.call("instance_config_read", { action: "read", path: "yesimbot-usage:local" });
  f.loader.reload.mockResolvedValueOnce({ isActive: false });
  expect(
    await f.call("instance_config_write", { action: "update", path: "yesimbot-usage:local", revision: read.revision, config: { password: "new-password" } }),
  ).toMatchObject({ error: "apply_failed", restored: true });
  expect(f.config).toEqual(before);
  f.loader.resolve.mockResolvedValue({} as never);
  f.store.catalog.invalidate();
  expect(await f.call("instance_config_read", { action: "read", path: "yesimbot-usage:local" })).toEqual({ error: "schema_unavailable" });
});

it("reads connections without touching the chat: public account fields and the settings page, never an OAuth URL or credentials", async () => {
  const f = await fixture();
  const snapshot = vi.fn(async () => ({
    available: true,
    configured: true,
    clientSecret: "private-client",
    accounts: [
      { id: "account", email: "owner@example.test", permissions: { gmail: "read" }, connectedAt: 1, needsReconnect: false, accessToken: "private-token" },
    ],
  }));
  f.ctx.services.set("yesimbotGoogle", { snapshot });
  const result = await f.call("instance_connections");
  expect(result.services[0].settingsPath).toBe("/settings/connections");
  expect(result.services[0]).not.toHaveProperty("action");
  expect(result.services[0].accounts[0].email).toBe("owner@example.test");
  expect(JSON.stringify(result)).not.toMatch(/private-client|private-token|authorizationUrl/);
});

// Connectors, MCP and extensions are added by the user or by the bot itself.
it("lets the main agent and a task install and remove an extension from npm", async () => {
  const f = await fixture();
  expect(await f.call("instance_extension_write", { action: "install", name: "yesimbot-extension-weather" }, "main")).toEqual({
    name: "yesimbot-extension-weather",
    status: "installing",
  });
  expect(f.extensions.install).toHaveBeenCalledWith("yesimbot-extension-weather", undefined);
  f.extensions.list.mockReturnValue([{ name: "yesimbot-extension-weather", version: "1.0.0", module: "weather", state: { state: "running" } }]);
  expect(await f.call("instance_extension_read", {}, "main")).toEqual({
    items: [{ name: "yesimbot-extension-weather", version: "1.0.0", module: "weather", status: "running" }],
  });
  expect(await f.call("instance_extension_write", { action: "remove", name: "yesimbot-extension-weather" })).toEqual({ ok: true });
  expect(f.extensions.remove).toHaveBeenCalledWith("yesimbot-extension-weather");
  expect(f.tools("task").some((tool) => tool.name === "instance_extension_write")).toBe(true);
});

it("lets the bot and a member's own console edit an installed extension, which neither the catalog nor the grant lists", async () => {
  const f = await fixture();
  Object.assign(f.config.plugins, { weather: { city: "上海" } });
  expect(f.store.permitted("weather")).toBe(false);
  f.extensions.list.mockReturnValue([{ name: "yesimbot-extension-weather", version: "1.0.0", module: "weather", state: { state: "running" } }]);
  expect(f.store.permitted("weather")).toBe(true);
  expect(f.store.listed("weather")).toBe(true);
  vi.stubEnv("YESIMBOT_TENANT_ID", "4b0b0c9e-5c43-4f6a-9d3e-0a1b2c3d4e5f");
  try {
    const member = new ConfigStore(f.host);
    expect(member.permitted("weather")).toBe(true);
    expect(member.permitted("yesimbot-xiaoheihe")).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("returns a refused install's registered code to the bot", async () => {
  const f = await fixture();
  f.extensions.install.mockImplementation(() => {
    throw new AppError("input_invalid", { effect: "none" });
  });
  expect(await f.call("instance_extension_write", { action: "install", name: "Bad Name" }, "main")).toEqual({ error: "input_invalid" });
});

it("lets the main agent see and manage background tasks across every conversation", async () => {
  const f = await fixture();
  const id = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
  const rows = [
    {
      id: id(1),
      channel: "direct-onebot-1",
      session: "s.jsonl",
      kind: "task",
      status: "running",
      instruction: "很长的说明".repeat(40),
      createdAt: 1,
      updatedAt: 5,
      key: "k1",
    },
    {
      id: id(2),
      channel: "shared-onebot-216",
      session: "s.jsonl",
      kind: "task",
      status: "queued",
      instruction: "排队中",
      createdAt: 2,
      updatedAt: 4,
      key: "k2",
    },
    ...Array.from({ length: 22 }, (_, n) => ({
      id: id(10 + n),
      channel: "direct-web-bot-owner",
      session: "s.jsonl",
      kind: "task",
      status: "succeeded",
      instruction: `done ${n}`,
      result: "ok",
      createdAt: 3,
      updatedAt: 3 - n / 100,
      key: `k${n}`,
      notification: "delivered",
      source: { secret: true },
    })),
  ];
  const tasks = {
    store: { list: vi.fn(async () => rows) },
    cancel: vi.fn(async (task: string) => ({ id: task, status: "cancelled" })),
    update: vi.fn(async (task: string, instruction: string) => ({ id: task, instruction })),
    progress: vi.fn(async (row: { id: string }) =>
      row.id === id(1) ? { steps: 2, recentSteps: ["查看日志：完成，1 秒", "重启服务：进行中，已 3 分钟"] } : undefined,
    ),
    progressLines: vi.fn(async () => new Map([[id(1), { steps: 2, lastStep: "重启服务：进行中，已 3 分钟" }]])),
  };
  Object.assign(f.core, { tasks });
  const overview = (await f.call("instance_tasks", {}, "main")) as {
    tasks: { id: string; conversation: string; instruction: string }[];
    olderFinished: number;
  };
  expect(overview.tasks.map((task) => task.id).slice(0, 2)).toEqual([id(1), id(2)]);
  expect(overview.tasks).toHaveLength(22);
  expect(overview.olderFinished).toBe(2);
  expect(overview.tasks[1]).toMatchObject({ conversation: "shared-onebot-216" });
  expect(Array.from(overview.tasks[0]!.instruction)).toHaveLength(101);
  expect(overview.tasks[0]).toMatchObject({ steps: 2, lastStep: "重启服务：进行中，已 3 分钟" });
  expect(await f.call("instance_tasks", { id: id(1) }, "main")).toMatchObject({ progress: { steps: 2, recentSteps: expect.any(Array) } });
  const full = await f.call("instance_tasks", { id: id(10) }, "main");
  expect(full).toMatchObject({ id: id(10), conversation: "direct-web-bot-owner", result: "ok" });
  expect(JSON.stringify(full)).not.toMatch(/secret|"key"|notification/);
  expect(await f.call("instance_tasks", { id: id(99) }, "main")).toEqual({ error: "task_not_found" });
  // A schedule's id stands for its runs (production, 2026-12-20: bots kept asking for a schedule by its id here).
  Object.assign(rows.at(-1)!, { kind: "schedule", key: `schedule:${id(80)}:2026-12-20T01:00:00.000Z` });
  expect(await f.call("instance_tasks", { id: id(80) }, "main")).toEqual({
    schedule: id(80),
    tasks: [expect.objectContaining({ id: id(31), kind: "schedule", schedule: id(80), status: "succeeded" })],
  });

  expect(await f.call("instance_task_control", { id: id(1), action: "cancel" }, "main")).toEqual({ id: id(1), status: "cancelled" });
  expect(tasks.cancel).toHaveBeenCalledWith(id(1));
  // The receipt names the task and its state; the instruction just written is not echoed back.
  expect(await f.call("instance_task_control", { id: id(1), action: "update", instruction: "  也看看日志  " }, "main")).not.toHaveProperty("instruction");
  expect(tasks.update).toHaveBeenCalledWith(id(1), "也看看日志");
  // Interrupted tasks have no reminder to close any more; the main conversation checks them itself.
  expect(await f.call("instance_task_control", { id: id(1), action: "dismiss" }, "main")).toEqual({ error: "invalid_instance_request" });
  expect(await f.call("instance_task_control", { id: id(1), action: "update" }, "main")).toEqual({ error: "invalid_instance_request" });
  expect(await f.call("instance_task_control", { id: "../x", action: "cancel" }, "main")).toEqual({ error: "invalid_instance_request" });
  expect(tasks.cancel).toHaveBeenCalledOnce();
});

it("lets the main agent, and no worker, make, change and remove the web chat's groups of bots", async () => {
  const f = await fixture();
  const characters = {
    main: "c1",
    list: async () => [
      { id: "c1", name: "主角" },
      { id: "c2", name: "助手" },
    ],
  };
  Object.assign(f.core, { tasks: { characters, agents: { list: async () => [{ name: "运维" }, { name: "巡检" }] } } });
  for (const role of ["task", "schedule"] as const) expect(f.tools(role).some((tool) => tool.name.startsWith("instance_group"))).toBe(false);
  const write = (value: unknown) => f.call("instance_group_write", value, "main");

  const made = (await write({ action: "create", title: " 运维群 ", members: ["运维", "助手", "运维"] })) as { id: string };
  expect(made).toEqual({ id: expect.any(String), title: "运维群", members: ["主角", "运维", "助手"] });
  expect(await f.call("instance_groups", {}, "main")).toEqual({ groups: [made] });
  expect(f.groupsChanged).toHaveBeenCalledOnce();
  expect(await write({ action: "update", id: made.id, members: ["运维", "没有的"] })).toEqual({
    error: "group_member_unknown",
    unknown: ["没有的"],
    bots: ["主角", "助手", "运维", "巡检"],
  });
  // The main bot is in every group, named or not.
  expect(await write({ action: "update", id: made.id, title: "巡检群", members: ["运维", "主角"] })).toEqual({
    ...made,
    title: "巡检群",
    members: ["主角", "运维"],
  });
  // A removed bot leaves every group it was in.
  const other = (await write({ action: "create", title: "值班群", members: ["运维", "巡检"] })) as { id: string };
  await f.groups.leave("运维");
  expect((await f.groups.list()).map((group) => group.members)).toEqual([["主角"], ["主角", "巡检"]]);
  expect(await write({ action: "remove", id: other.id })).toEqual({ removed: true });
  for (const value of [
    { action: "create", title: "少成员" },
    { action: "create", title: " ", members: [] },
    { action: "remove" },
    { action: "say", id: made.id },
  ])
    expect(await write(value)).toEqual({ error: "invalid_instance_request" });
  expect(await write({ action: "remove", id: "nope" })).toEqual({ error: "group_not_found" });
  expect(await write({ action: "remove", id: made.id })).toEqual({ removed: true });
  expect(await f.groups.list()).toEqual([]);
  expect(f.forget.mock.calls).toEqual([[other.id], [made.id]]);
  expect(f.groupsChanged).toHaveBeenCalledTimes(6);
  expect(await f.groups.list()).toEqual([]);
});
