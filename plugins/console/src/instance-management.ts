import { relative } from "node:path";

import type { AgentTool, AgentToolExecuteContext } from "@yesimbot/agent-runtime";
import { channelStorageDirectory, type GoogleConnector } from "@yesimbot/contracts";
import { AppError, errorEntry, newId } from "@yesimbot/foundation";
import type { ChatAccount } from "koishi-plugin-yesimbot/kernel";
import { PLATFORMS, type ChannelContext } from "koishi-plugin-yesimbot/kernel";
import { z } from "zod/v4";

import type { BotGroups } from "./bot-groups.js";
import { collectSecretValues, isObject } from "./config/secrets.js";
import { ConfigError, ConfigStore } from "./config/store.js";
import type { Host } from "./host.js";
import { createGroupTools, GROUP_ERRORS } from "./instance-groups.js";
import { createShellTool } from "./instance-shell.js";
import { createWorkTools, WORK_ERRORS } from "./instance-work.js";
import { deviceFileBytes, installMcpScript, listMcpScripts, MCP_SCRIPT_ERRORS, MCP_SCRIPT_MAX_BYTES, mcpScriptName, readMcpScript } from "./mcp-scripts.js";
import type { MemoryService } from "./memory-service.js";
import { pluginBaseName } from "./shared/plugin-catalog.js";
import type { PluginConfigEntry, PluginsSnapshot } from "./shared/plugin-config.js";
import { extensionItems } from "./webui/extensions.js";
import { sharedAppConfigured } from "./webui/google.js";
import { redactLog } from "./webui/system.js";

const CONFIG = { path: z.string(), revision: z.string(), config: z.record(z.string(), z.unknown()), enabled: z.boolean() };
const MEMORY_ERRORS = new Map([
  ["memory_unavailable", 503],
  ["memory_not_found", 404],
  ["memory_revision_conflict", 409],
  ["invalid_memory_page", 400],
  ["invalid_memory_content", 400],
  ["invalid_memory_visibility", 400],
]);
const SAFE_ERRORS = new Set<string>([...WORK_ERRORS, ...GROUP_ERRORS, ...MCP_SCRIPT_ERRORS, "invalid_instance_request", "schema_unavailable"]);
const INSTANCE_ADMIN_SKILL = {
  name: "instance-admin",
  description:
    "查看和管理这个实例本身：插件配置、扩展、MCP 服务器、服务连接、全部长期记忆、网页里由 bot 组成的群聊，以及所有会话的后台任务。要改设置、装扩展、加 MCP、开群管理、盘点或删改记忆、建或改 bot 群聊、查看别的会话的任务时读它。",
  instructions: `# 管理实例

instance_* 工具查看和管理这个实例：配置、扩展、连接、长期记忆、bot 群聊，以及所有会话的后台任务。task_* 只管当前会话，instance_* 管全部会话；定时任务都用 schedule_*，schedule_list 的 all=true 看所有会话的。

## 能不能做由你判断
这些工具不校验是谁在要求，做不做由你决定。它们动的是整个实例和所有会话：改配置、装扩展、加 MCP、删改记忆、处理别的会话的任务或定时任务会影响所有人，把别的会话的内容或全库记忆（含主人的私人记忆）说出来会暴露别人的信息。先想清楚是谁在要求、在什么场合、会影响谁、能不能撤回，再决定做不做、说多少；拿不准时不做，说明原因。

## 改动
- 改动前先读最新 revision；改配置还要先读 schema。以工具回执核实结果。
- 连接要用户在浏览器里授权，不得声称已连接。

## 长期记忆
recall 只检索当前会话获授权的相关记忆，空结果不代表全库为空。盘点全库用 instance_memory_read 的 action=list 并跟进 nextCursor，正文按需用 action=read。长期记忆与聊天历史、摘要、归档相互独立，删改记忆不会清空聊天记录。

## 工具
工具能否使用由代码决定，配置里没有工具开关。网页、私聊和回复范围里开了「允许写工具」的群什么工具都能用，其他群只有只读工具；要让一个群也能写，在回复范围里给它开「允许写工具」（allowedChannels 规则的 skipSensitiveCheck）。

## QQ 群管理
禁言、解禁、踢人按群开启：把群号加入 yesimbot-onebot-utils 的 moderationGroups，之后在该群里就能用，你自己须是群管理员。

## MCP 服务器
MCP 服务器在 yesimbot-mcp-client 的 mcpServers 里，你可以直接添加、修改、停用。
- http/sse 填地址。
- stdio 是在宿主程序所在的服务器上运行的命令，不在用户电脑上，电脑上的文件路径服务器看不到。自己写的 Node 脚本先在电脑上测好，再用 instance_mcp_script_install 复制到服务器，按它返回的 stdio（command 为 node，args 为返回的路径）配置；现成的包也可以用 npx 等方式获取。已在服务器上的脚本用 instance_mcp_script_export 取到电脑上改，也可以用 instance_shell 直接在服务器上改、装依赖、试运行。
- 返回结果必须清洗：只留模型要用的字段，去掉空值、内部 ID、跟踪链接和重复内容，小数保留够用的位数，文本原样返回，不要把 JSON 再编码成字符串。自己写的脚本直接这样返回；现成的服务返回冗余时，写一层 Node 脚本清洗后再接。
- conversations 不填时本实例所有会话都能用它的工具；填了就只有列出的会话能用。只给当前会话用时，填 instance_config_read 返回的 conversation。
- 已有的 env、headers 读回时是隐藏标记，原样传回即保留；整体替换时要给出完整的新值。
- 加完读一次配置，并看工具是否出现，以此核实。
- 服务器连不上、退出或工具调用失败：读 mcp-servers 技能，用 mcp_servers 看状态和输出、改好后单独重启它；更早的经过用 instance_logs 查。

## 技能
同一类事反复要讲清做法时，把做法写成技能（instance_skill_write），以后遇到这类事先读它再做；做法变了就改写，过时了就删（instance_skill_delete）。instance_skills 列出全部技能。`,
};

interface InstanceToolContext {
  scope: ChannelContext;
  bot: ChatAccount;
  role: "main" | "task" | "schedule";
  logSecrets: Set<string>;
  groups: BotGroups;
  /** A hosted member instance: the host's log is not its own to read, as on the console's log page. */
  tenant?: boolean;
}

/** All targets are closed over this runtime's stores. No instance/account/filesystem target is accepted. */
export function createInstanceTools(ctx: Host, store: ConfigStore, context: InstanceToolContext): AgentTool[] {
  const { scope, role, logSecrets, groups, tenant } = context;
  // Nobody is checked: actions still take a no-op `authorize` where the stores ask for one.
  const authorize = () => {};
  const memoryService = () => {
    const memory = ctx.get("yesimbotMemory") as MemoryService | undefined;
    if (!memory) throw Error("memory_unavailable");
    return memory;
  };
  const editable = async (path: string) => {
    const entry = store.resolve(path);
    const schema = await store.catalog.schema(pluginBaseName(entry.key));
    if (!schema.schema) throw Error("schema_unavailable");
    return schema;
  };
  const tool = (
    name: string,
    description: string,
    write: boolean,
    shape: z.ZodRawShape,
    action: (value: Record<string, unknown>, authorize: () => void, execution: AgentToolExecuteContext) => Promise<unknown> | unknown,
  ): AgentTool => ({
    name,
    description,
    capability: {
      platforms: PLATFORMS.map((platform) => platform.id),
      contexts: ["direct", "group"],
      executionKind: write ? "service" : "read",
    },
    inputSchema: z.strictObject(shape),
    execute: async (value, execution) => {
      try {
        return await action(input(value, Object.keys(shape)), authorize, execution);
      } catch (error) {
        if (error instanceof ConfigError)
          return {
            error: error.code,
            status: error.status,
            ...(error.path ? { path: error.path } : {}),
            ...(error.restored !== undefined ? { restored: error.restored } : {}),
          };
        const message = error instanceof Error ? error.message : "";
        if (MEMORY_ERRORS.has(message)) return { error: message, status: MEMORY_ERRORS.get(message) };
        if (SAFE_ERRORS.has(message)) return { error: message };
        // Any other registered error (an install refused) says itself.
        return { error: error instanceof AppError && errorEntry(error.code) ? error.code : "instance_operation_failed" };
      }
    },
  });
  const reads: AgentTool[] = [
    tool(
      "instance_memory_read",
      "读取当前实例的长期记忆（只读）。action=list 分页列出全部有效长期记忆（含待审阅旧记忆）的摘要、id、visibility 和 revision，不按关键词筛选，可选 limit（默认 50，最多 200）和 cursor；有 nextCursor 时需继续分页，读完才能判断全库为空。action=read 按目录中的 id 读取一条记忆的完整正文、visibility 与 revision，需要 id，不返回原始证据、聊天记录或文件路径。此目录不是聊天历史，recall 为空也不代表全库为空。修改或删除用 instance_memory_write，携带刚读取的 revision。",
      false,
      {
        action: z.enum(["list", "read"]),
        id: z.string().max(256).optional(),
        limit: z.int().min(1).max(200).optional(),
        cursor: z.string().max(512).optional(),
      },
      async (value) => {
        if (value.action === "read") return need(value, "id") ?? memoryService().read(memoryId(value.id));
        const limit = value.limit ?? 50;
        if (
          !Number.isInteger(limit) ||
          (limit as number) < 1 ||
          (limit as number) > 200 ||
          (value.cursor !== undefined && (typeof value.cursor !== "string" || value.cursor.length > 512))
        )
          throw Error("invalid_instance_request");
        const page = await memoryService().list({ limit: limit as number, ...(value.cursor !== undefined ? { cursor: value.cursor as string } : {}) });
        return {
          memories: page.memories.map(({ id, content, type, visibility, revision, updatedAt, source }) => ({
            id,
            summary: Array.from(content).slice(0, 160).join(""),
            type,
            visibility,
            revision,
            updatedAt,
            source,
          })),
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        };
      },
    ),
    tool(
      "instance_config_read",
      "读取本实例可自行管理的插件配置（只读）。action=list 读取配置目录与当前 revision，宿主基础设施不在可修改范围；action=read 读取单个插件的配置和 schema，需要 path，秘密字段返回保留标记，conversation 是当前会话的标识。修改配置用 instance_config_write，携带本次 revision。",
      false,
      { action: z.enum(["list", "read"]), path: CONFIG.path.optional() },
      async (value) => {
        if (value.action === "list") return catalogView(await store.catalog.snapshot());
        const missing = need(value, "path");
        if (missing) return missing;
        const path = string(value.path);
        const schema = await editable(path);
        const snapshot = await store.read(path);
        return { ...snapshot, ...schema, conversation: channelStorageDirectory(scope) };
      },
    ),
    ...(tenant
      ? []
      : [
          tool(
            "instance_logs",
            "读取宿主程序的日志（只读，凭据已打码），查工具、MCP 服务器、模型、后台任务出错的原因。不带参数是最近一小时；since、until 写 ISO 时间（如 2026-12-21T08:00:00Z）；level 只看这一级及更严重的（warn 是警告和错误）；scope 按模块前缀筛（如 yesimbot.mcp-client）；text 按包含的文字筛（如服务器名、工具名、诊断编号）。",
            false,
            {
              since: z.string().optional(),
              until: z.string().optional(),
              level: z.enum(["debug", "info", "warn", "error"]).optional(),
              scope: z.string().optional(),
              text: z.string().optional(),
            },
            async (value) => {
              const since = value.since === undefined ? ctx.clock.now() - 3_600_000 : Date.parse(string(value.since));
              const until = value.until === undefined ? undefined : Date.parse(string(value.until));
              if (Number.isNaN(since) || Number.isNaN(until)) throw Error("invalid_instance_request");
              const records = await ctx.readLogs({
                since,
                ...(until !== undefined ? { until } : {}),
                ...(value.level !== undefined ? { level: value.level as "debug" | "info" | "warn" | "error" } : {}),
                ...(value.scope !== undefined ? { scope: string(value.scope) } : {}),
                ...(value.text !== undefined ? { text: string(value.text) } : {}),
              });
              return { records: records.map((record) => redactFields(record, logSecrets)) };
            },
          ),
        ]),
    tool(
      "instance_extension_read",
      "列出本实例从 npm 安装的扩展：包名、版本、模块 ID（module）、状态（installing 安装中、running 运行中、disabled 已停用、waiting、failed）和失败原因（error）。扩展的设置就是它模块的配置，用 instance_config_read / instance_config_write 读改，路径就是模块 ID。安装、移除用 instance_extension_write。",
      false,
      {},
      () => ({ items: extensionItems(ctx) }),
    ),
    tool(
      "instance_connections",
      "只读：查看本实例可用的服务连接和安全账户摘要。连接或重新授权由用户在网页「设置 → 服务连接」（settingsPath）完成；本工具不会在对话里放按钮，返回结果也不代表已经连接。",
      false,
      {},
      async (_value, authorize) => {
        if (!store.permitted("yesimbot-google")) return { services: [] };
        const connector = ctx.get("yesimbotGoogle") as GoogleConnector | undefined;
        const snapshot = connector
          ? await connector.snapshot()
          : { available: true, configured: process.env.YESIMBOT_TENANT_ID ? sharedAppConfigured() : false, accounts: [] };
        authorize();
        // Pick the public fields even if a connector implementation accidentally adds a credential.
        return {
          services: [
            {
              id: "google",
              label: "Google",
              available: snapshot.available,
              configured: snapshot.configured,
              accounts: snapshot.accounts.map((account) => ({
                id: account.id,
                email: account.email,
                ...(account.name ? { name: account.name } : {}),
                permissions: account.permissions,
                connectedAt: account.connectedAt,
                needsReconnect: account.needsReconnect,
              })),
              // A fixed page in this console; nothing in the chat changes when the bot reads this.
              settingsPath: "/settings/connections",
            },
          ],
        };
      },
    ),
  ];
  reads.push(
    tool(
      "instance_skills",
      "本实例磁盘上的全部技能：名称、说明、文件位置，以及只在哪些会话可用（不填即所有会话）。当前会话能用的技能已列在提示里；这里还包括只给别的会话的。",
      false,
      {},
      () => ({
        skills: ctx.yesimbot.skills.list().map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: relative(ctx.baseDir, skill.file),
          ...(skill.conversations?.length ? { conversations: skill.conversations } : {}),
        })),
      }),
    ),
  );
  const work = createWorkTools(ctx, tool);
  reads.push(...work.reads);
  return [
    ...reads,
    ...work.writes,
    // The server is the owner's: a hosted member instance has no shell on it.
    ...(tenant ? [] : [createShellTool(ctx, tool)]),
    // Who works together is the main bot's to arrange, like the bots themselves (`task_agent`).
    ...(role === "main" ? createGroupTools(ctx, tool, groups) : []),
    tool(
      "instance_memory_write",
      "按用户明确要求修改或删除本实例已选中的长期记忆；先用 instance_memory_read 读取，并携带最新 revision，冲突时重新读取。action=update 修改正文，需要 id、revision、content；只编辑正文时省略 visibility，保留原范围，改变范围须显式选择，visibility=shared 会向本实例其他会话公开正文，必须是用户明确选择。action=delete 删除记忆及其记忆证据文件，需要 id、revision；删除不会删除聊天历史、会话摘要或归档，也不能代替清空聊天记录。聊天历史和原始证据不由此编辑。",
      true,
      {
        action: z.enum(["update", "delete"]),
        id: z.string().max(256),
        revision: z.int().min(0).optional(),
        content: z.string().max(16000).optional(),
        visibility: z.enum(["owner", "conversation", "shared"]).optional(),
      },
      (value, authorize) => {
        const missing = need(value, "revision", ...(value.action === "update" ? ["content"] : []));
        if (missing) return missing;
        if (value.action === "delete") return memoryService().delete({ id: memoryId(value.id), revision: memoryRevision(value.revision) }, authorize);
        if (typeof value.content !== "string" || (value.visibility !== undefined && !["owner", "conversation", "shared"].includes(String(value.visibility))))
          throw Error("invalid_instance_request");
        return memoryService().update(
          {
            id: memoryId(value.id),
            revision: memoryRevision(value.revision),
            content: value.content,
            ...(value.visibility !== undefined ? { visibility: value.visibility as "owner" | "conversation" | "shared" } : {}),
          },
          authorize,
        );
      },
    ),
    tool(
      "instance_config_write",
      "修改本实例单个插件的配置，必须携带最新 revision；先用 instance_config_read 读取 schema，保留秘密标记和未知字段，验证、应用与失败回滚复用 ConfigStore。action=update 更新配置，需要 path、revision、config；action=set_enabled 启用或停用已有插件，需要 path、revision、enabled，不会安装新的原生 Koishi 插件。",
      true,
      {
        action: z.enum(["update", "set_enabled"]),
        path: CONFIG.path,
        revision: CONFIG.revision,
        config: CONFIG.config.optional(),
        enabled: CONFIG.enabled.optional(),
      },
      async (value, authorize) => {
        const missing = need(value, value.action === "update" ? "config" : "enabled");
        if (missing) return missing;
        const path = string(value.path);
        if (value.action === "set_enabled") {
          if (typeof value.enabled !== "boolean") throw Error("invalid_instance_request");
          return store.setEnabled(revision(value.revision), path, value.enabled, authorize);
        }
        const current = revision(value.revision);
        if (!isObject(value.config)) throw Error("invalid_instance_request");
        const { schema, dynamics } = await editable(path);
        for (const secret of collectSecretValues(value.config, schema, dynamics)) logSecrets.add(secret);
        return store.update(current, path, value.config, authorize);
      },
    ),
    tool(
      "instance_extension_write",
      "从 npm 安装或移除本实例的扩展。扩展是在本实例主程序里运行的代码，只装用户点名或明确同意的包。action=install 需要 name（npm 包名），version 可选（1.2.3 这样的确定版本，不填装最新版）；在后台安装，返回后用 instance_extension_read 查看结果，装好即启用，需要填设置时按它模块的 schema 用 instance_config_write 改。action=remove 需要 name：停用扩展，删除它的设置和安装文件，它写下的数据保留。",
      true,
      { action: z.enum(["install", "remove"]), name: z.string().max(214), version: z.string().max(80).optional() },
      async (value, authorize) => {
        authorize();
        if (value.action === "install") return { ...ctx.extensions.install(value.name, value.version), status: "installing" };
        await ctx.extensions.remove(value.name);
        return { ok: true };
      },
    ),
    tool(
      "instance_mcp_script_export",
      "本实例 MCP 目录里的 Node.js 脚本（stdio 服务器运行的那些）。不带参数列出脚本：名称、大小、修改时间。带 name 把这个脚本复制到当前会话所用电脑的工作目录（path 是那里的相对路径，默认用脚本名，同名会覆盖），在电脑上改好、测过，再用 instance_mcp_script_install 装回。",
      false,
      { name: z.string().max(64).optional(), path: z.string().max(4096).optional() },
      async (value, _authorize, execution) => {
        if (value.name === undefined) return { scripts: await listMcpScripts(ctx.baseDir) };
        const name = string(value.name);
        const bytes = await readMcpScript(ctx.baseDir, name);
        const path = value.path === undefined ? name : string(value.path);
        const devices = ctx.yesimbot.devices;
        const deviceId = devices.workspaceDevice(scope);
        if (!deviceId) throw Error("mcp_computer_unavailable");
        const result = await devices.invoke(
          deviceId,
          {
            scope,
            operationId: newId(),
            capability: "workspace.files",
            method: "write",
            input: { path, data: bytes.toString("base64") },
            expiresAt: ctx.clock.now() + 30_000,
          },
          execution.abortSignal,
        );
        if (result.status !== "succeeded")
          return { error: "mcp_script_write_failed", computer: { status: result.status, ...("code" in result && result.code ? { code: result.code } : {}) } };
        return { name, path, bytes: bytes.length };
      },
    ),
    tool(
      "instance_mcp_script_install",
      `把当前会话所用电脑上的一个 MCP 脚本复制到本实例 Koishi 主程序所在服务器的 MCP 目录，返回它在服务器上的绝对路径和可直接用的 stdio 配置（command 为 node，args 为该路径）。path 是电脑上当前会话工作目录里的相对路径；name 可选，默认用原文件名，同名会覆盖。只支持 Node.js 脚本（.mjs/.cjs/.js，最大 ${MCP_SCRIPT_MAX_BYTES / 1024} KB），需要的依赖用 instance_shell 在 mcp/ 下安装。覆盖已在用的脚本后，用 mcp_servers 重启对应的服务器换成新脚本。`,
      true,
      { path: z.string().max(4096), name: z.string().max(64).optional() },
      async (value, authorize, execution) => {
        const path = string(value.path);
        const name = mcpScriptName(path, value.name === undefined ? undefined : string(value.name));
        const devices = ctx.yesimbot.devices;
        const deviceId = devices.workspaceDevice(scope);
        if (!deviceId) throw Error("mcp_computer_unavailable");
        const result = await devices.invoke(
          deviceId,
          {
            scope,
            operationId: newId(),
            capability: "workspace.files",
            method: "read",
            input: { path },
            expiresAt: ctx.clock.now() + 30_000,
          },
          execution.abortSignal,
        );
        // The computer's own answer (missing file, refused path) is the useful part for the bot.
        if (result.status !== "succeeded")
          return { error: "mcp_script_read_failed", computer: { status: result.status, ...("code" in result && result.code ? { code: result.code } : {}) } };
        const bytes = deviceFileBytes(result.output);
        authorize();
        return installMcpScript(ctx.baseDir, name, bytes);
      },
    ),
    tool(
      "instance_skill_write",
      "写一个本实例的技能，或改写已有的（同名即改写，原来只在某些会话可用的仍只在那些会话）。name 用小写字母、数字和连字符；description 一句话写清是做什么的、什么时候读，模型只凭这句决定读不读；content 是 SKILL.md 的正文（Markdown，不含开头的 name/description 段）。写好后新开始的会话和后台任务就能看到，正在进行的会话空闲后换上。",
      true,
      { name: z.string().max(64), description: z.string().max(1024), content: z.string() },
      async (value, authorize) => {
        authorize();
        try {
          const { file, replaced } = await ctx.yesimbot.skills.write({
            name: string(value.name),
            description: string(value.description),
            content: string(value.content),
          });
          return { name: value.name, path: relative(ctx.baseDir, file), replaced };
        } catch (error) {
          if (error instanceof AppError && error.code === "skill_invalid") return { error: error.code, reason: error.detail };
          throw error;
        }
      },
    ),
    tool(
      "instance_skill_delete",
      "删除本实例的一个技能（instance_skills 列出的），连同它目录里的其他文件。",
      true,
      { name: z.string().max(64) },
      async (value, authorize) => {
        authorize();
        await ctx.yesimbot.skills.remove(string(value.name));
        return { name: value.name, deleted: true };
      },
    ),
  ];
}

/** Register as a normal channel plugin, so background tasks receive the same trusted stores. */
export function installInstanceManagement(ctx: Host, logSecrets: Set<string>, groups: BotGroups, tenant: boolean) {
  const store = new ConfigStore(ctx, { selfService: true });
  ctx.on("internal/schema", () => store.catalog.invalidate());
  ctx.on("config", () => store.catalog.invalidate());
  ctx.inject(["yesimbot"], (scope) => {
    const dispose = scope.yesimbot.agent.use({
      id: "yesimbot-instance-management",
      setup: (context, bot, runtime) => {
        const tools = createInstanceTools(scope, store, {
          scope: context,
          bot,
          role: runtime?.executionRole ?? "main",
          logSecrets,
          groups,
          tenant,
        });
        // Managing the instance is occasional: its rules and tools wait in a skill until the work comes up.
        return tools.length ? { name: "instance-management", tools, skills: [{ ...INSTANCE_ADMIN_SKILL, tools: tools.map((tool) => tool.name) }] } : null;
      },
    });
    scope.on("dispose", dispose);
  });
  return { store };
}

/**
 * The config catalog as the model reads it: each module by its path and state, with a label only where it says more
 * than the path and the flags only when set. The console's page keeps the full snapshot.
 */
function catalogView(snapshot: PluginsSnapshot) {
  const entry = (item: PluginConfigEntry): Record<string, unknown> => ({
    path: item.path,
    ...(item.label !== item.name ? { label: item.label } : {}),
    status: item.status,
    ...(item.needsConfig ? { needsConfig: true } : {}),
    ...(item.locked ? { locked: true } : {}),
    ...(item.children?.length ? { children: item.children.map(entry) } : {}),
  });
  return {
    revision: snapshot.revision,
    ...(snapshot.writable ? {} : { writable: false }),
    tree: snapshot.tree.map(entry),
    available: snapshot.available.map((item) => (item.label !== item.name ? `${item.name}（${item.label}）` : item.name)),
  };
}

/** A call that omits a field its action needs is refused with what to add, not run. */
/** A log record with every string in it masked by the instance's known secrets. */
function redactFields(value: unknown, secrets: Iterable<string>): unknown {
  if (typeof value === "string") return redactLog(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactFields(item, secrets));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactFields(item, secrets)]));
  return value;
}

function need(value: Record<string, unknown>, ...fields: string[]) {
  const missing = fields.filter((field) => value[field] === undefined);
  return missing.length
    ? { status: "rejected" as const, code: "invalid_instance_request", message: `action=${String(value.action)} 需要 ${missing.join("、")}。` }
    : undefined;
}

function input(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!isObject(value) || Object.keys(value).some((key) => !allowed.includes(key)) || JSON.stringify(value).length > 256 * 1024)
    throw Error("invalid_instance_request");
  return value;
}

function string(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 1024) throw Error("invalid_instance_request");
  return value;
}

function revision(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw Error("invalid_instance_request");
  return value;
}

function memoryId(value: unknown): string {
  const id = string(value);
  if (id.length > 256 || id.includes("/") || id.includes("\\") || Array.from(id).some((character) => character.codePointAt(0)! < 32))
    throw Error("invalid_instance_request");
  return id;
}

function memoryRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw Error("invalid_instance_request");
  return value as number;
}
