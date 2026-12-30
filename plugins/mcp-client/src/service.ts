import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { jsonSchema, type AgentTool, type AgentToolExecuteContext } from "@yesimbot/agent-runtime";
import { channelStorageDirectory } from "@yesimbot/contracts";
import { AppError, decodeBase64, errorFields, logger, redact, toToolResult, type Clock, type ToolFailure } from "@yesimbot/foundation";
import { createToolPolicyHooks, guardToolPolicy, hasAllowedTools, PLATFORMS, toolSelected } from "koishi-plugin-yesimbot/kernel";
import type {
  ApprovalRecord,
  Approvals,
  ArtifactStore,
  ChannelContext,
  ChannelPluginSetupContext,
  ChatAccount,
  ModuleSkill,
  SkillfulPlugin,
  ToolDescriptor,
  ToolGroup,
} from "koishi-plugin-yesimbot/kernel";

import type { Config } from "./config.js";
import { classifyToolRisk, hashArgs, inspectLatestConfirmationInput, type ConfirmationBlockReason } from "./confirmation.js";
import { MCP_ERRORS } from "./errors.js";
import { connectMcpServer } from "./transports.js";
import type { McpClientTransport } from "./types.js";

export const MCP_CLIENT_ID = "yesimbot-mcp-client";

const log = logger("yesimbot.mcp-client");

/** The longest delay a Node timer takes; a longer one fires at once. */
const LONGEST_TIMER_MS = 2_147_483_647;

const SUPPORTED_IMAGE_MIMES: Record<string, true> = { "image/jpeg": true, "image/png": true, "image/gif": true, "image/webp": true };

/** How much of a stdio server's stderr its state keeps for the bot: the latest lines, which tell why it failed. All of it goes to the log. */
const MCP_STDERR_LINES = 200;

/** Bounds a server's line in the skill catalog, which every prompt carries; its SKILL.md keeps all it says. */
const MCP_SKILL_DESCRIPTION_CHARS = 200;

const MCP_ARTIFACT_GUIDANCE =
  "MCP 工具可能返回 artifact:// 媒体引用。这些是工具产生的不可变工件，不是内联媒体；" +
  "需要媒体内容时请调用 Core 的 read 工具。媒体不会是 Base64，远端 URL 也不会被自动下载；结果里公开的 https 图片网址可以直接交给 read 查看。";

const MCP_SERVERS_SKILL: ModuleSkill = {
  name: "mcp-servers",
  description: "查看和修复 MCP 服务器：某个 MCP 工具调用失败、服务器连不上或退出时读它。",
  instructions: [
    "# MCP 服务器",
    "",
    "MCP 工具失败时，结果里的 reason 或 serverMessage 写着原因。照下面的顺序查和修，修完自己核实：",
    "",
    "1. mcp_servers 不带参数，看哪个服务器不在 connected，以及它的 error。",
    "2. mcp_servers 带 server，看它最近写到 stderr 的输出，找出原因（脚本报错、依赖缺失、网络不通、配置写错）。",
    "3. 修（下面的 instance_* 工具只在主人自己的会话里有，别处只能重启）：配置（命令、参数、环境变量、启用）用 instance_config_read / instance_config_write 改 yesimbot-mcp-client 模块；脚本的错误有 instance_shell 时直接在服务器上用它试运行这条命令、装缺的依赖、改脚本，没有时在电脑上改好、测过，再用 instance_mcp_script_install 装到宿主。",
    "4. mcp_servers 带 server 和 restart: true 重启它，确认状态是 connected、工具都在，再实际调用一次。",
    "",
    "修不好时如实说明查到的原因和试过的做法。",
  ].join("\n"),
  tools: ["mcp_servers"],
};

const MCP_CONFIRMATION_GUIDANCE =
  "部分 MCP 工具会产生外部副作用。返回 confirmation_required 的调用没有被执行，也不代表操作已完成；" +
  "要由提出请求的人在同一频道回复精确的「确认 <短码>」，或由主人在控制台的审批卡片上批准；身份丢失时聊天确认不会执行。" +
  "控制台的决定会以事件通知你：批准了就用完全相同的参数再调用一次，拒绝了就告诉对方。" +
  "不得自行编造或复用短码，也不得自行填写确认字段；参数变化后必须重新申请。";

/** Content blocks, or a failure; a failure the server reported carries its own (redacted) text. */
export type McpToolOutput = Array<McpToolOutputBlock> | (ToolFailure & { serverMessage?: string; reason?: string });

/** A configured server as `mcp_servers` shows it. */
export interface McpServerState {
  readonly name: string;
  readonly type: "stdio" | "http" | "sse";
  /** `exited`: it was connected and its connection closed (a stdio server's process ended). */
  readonly status: "connected" | "failed" | "exited" | "disabled";
  readonly since?: string;
  readonly error?: string;
  readonly tools: readonly string[];
  /** Its latest stderr lines, for a stdio server. */
  readonly stderr: readonly string[];
}

export interface McpToolOutputBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

/** What the service takes from Core: the conversation identity, the channel's artifact store, and publication of its tools. */
export interface McpHost {
  conversation(scope: ChannelContext): Promise<Parameters<typeof hasAllowedTools>[0]>;
  resources(scope: ChannelContext): Promise<{ artifacts: ArtifactStore }>;
  /** Where calls that may change something outside wait for approval (Core's). */
  readonly approvals: Pick<Approvals, "allowed" | "current" | "request" | "decide" | "use">;
  /** Publishes the service's per-channel plugin; the result withdraws it. */
  publish(plugin: {
    readonly id: string;
    toolGroups(): readonly ToolGroup[];
    setup(scope: ChannelContext, account: ChatAccount, runtime?: ChannelPluginSetupContext): Promise<SkillfulPlugin>;
  }): () => void;
}

interface ServerStateRecord {
  status: "connected" | "failed" | "exited";
  since: number;
  error?: string;
  readonly stderr: string[];
}

/** What a server says about itself when it connects. */
interface McpServerInfo {
  readonly title?: string;
  readonly description?: string;
  readonly instructions?: string;
}

interface McpToolEntry {
  readonly serverName: string;
  readonly upstreamToolName: string;
  readonly requiresConfirmation: boolean;
  readonly tool: AgentTool;
}

/** The MCP client: connects the configured servers, lists their tools and offers them to every channel behind the confirmation gate. */
export class McpService {
  public readonly id = MCP_CLIENT_ID;

  private transports: Map<string, McpClientTransport> = new Map();
  private clients: Map<string, Client> = new Map();
  private registeredTools: McpToolEntry[] = [];
  private readonly registry = new Map<string, Record<string, McpToolEntry>>();
  private readonly states = new Map<string, ServerStateRecord>();
  private servers = new Map<string, McpServerInfo>();
  private disposeAgentPlugin?: () => void;

  public constructor(
    private readonly config: Config,
    private readonly host: McpHost,
    private readonly clock: Clock,
  ) {}

  public async setup(scope: ChannelContext, account: ChatAccount, runtime?: ChannelPluginSetupContext): Promise<SkillfulPlugin> {
    const accessScope = scope.selfId === undefined ? { ...scope, selfId: account.selfId } : scope;
    const conversation = await this.host.conversation(accessScope);
    const here = conversationKey(scope);
    const offered = this.registeredTools.filter((entry) => this.servesHere(entry.serverName, here, runtime?.agent));
    // Same check as the tool gate: platform settings, chat kind and the enabled switch.
    const anyAllowed = (names: readonly string[]) =>
      hasAllowedTools(
        conversation,
        names.map((name) => ({
          name,
          pluginId: this.id,
          contexts: ["direct", "group"],
          capability: offered.find((entry) => entry.tool.name === name)?.tool.capability,
        })),
      );
    const admin = this.serversTool();
    const adminDescriptor: ToolDescriptor = { name: admin.name, pluginId: this.id, contexts: ["direct", "group"], capability: admin.capability };
    const [adminTool] = guardToolPolicy([admin], conversation, [adminDescriptor]);
    const adminPart = adminTool ? { tools: [adminTool], skills: [MCP_SERVERS_SKILL] } : { tools: [], skills: [] };
    if (!anyAllowed(offered.map((entry) => entry.tool.name)))
      return { name: "mcp-client", ...adminPart, ...createToolPolicyHooks(conversation, [adminDescriptor]) };

    const resources = await this.host.resources(accessScope);
    const channelTools = offered.map((entry) => wrapToolWithArtifacts(this.withConfirmationGate(entry, accessScope), resources.artifacts, runtime));
    const descriptors: ToolDescriptor[] = channelTools.map((tool) => ({
      name: tool.name,
      pluginId: this.id,
      contexts: ["direct", "group"],
      capability: tool.capability,
    }));
    const tools = guardToolPolicy(channelTools, conversation, descriptors);
    return {
      name: "mcp-client",
      tools: [...tools, ...adminPart.tools],
      skills: [...this.serverSkills(new Set(tools.map((tool) => tool.name))), ...adminPart.skills],
      ...createToolPolicyHooks(conversation, [...descriptors, adminDescriptor]),
    } satisfies SkillfulPlugin;
  }

  /**
   * A server limited to some conversations offers its tools only there, and to the background work of a bot given its
   * tools wherever that work was handed over (user, 2026-12-20: tools follow the bot); one without a list, everywhere.
   */
  private servesHere(server: string, conversation: string | undefined, agent: ChannelPluginSetupContext["agent"]): boolean {
    const only = this.config.mcpServers[server]?.conversations;
    if (!only?.length || (conversation !== undefined && only.includes(conversation))) return true;
    return !!agent && this.registeredTools.some((entry) => entry.serverName === server && toolSelected(agent.tools, entry.tool.name));
  }

  /** `mcp_servers`: how the bot sees its MCP servers, and starts one anew after it fixed it. */
  private serversTool(): AgentTool {
    return {
      name: "mcp_servers",
      capability: { platforms: PLATFORMS.map((platform) => platform.id), executionKind: "service" },
      description:
        "MCP 服务器的状态：不带参数列出全部服务器（运行状态、起始时间、最近的错误、工具）；带 server 再加上它最近写到 stderr 的输出（最多 " +
        MCP_STDERR_LINES +
        " 行）；带 server 和 restart: true 按现在的配置重新启动它，返回启动后的状态。",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          server: { type: "string", description: "服务器名" },
          restart: { type: "boolean", description: "重新启动这个服务器" },
        },
        additionalProperties: false,
      }),
      execute: async (input: unknown) => {
        const { server, restart } = (input ?? {}) as { server?: string; restart?: boolean };
        if (server === undefined) return this.serverStates().map(({ stderr: _stderr, ...state }) => state);
        try {
          if (restart) return await this.restart(server);
        } catch (error) {
          return toToolResult(error);
        }
        const state = this.serverStates().find((item) => item.name === server);
        return state ?? toToolResult(new AppError(MCP_ERRORS.mcp_server_unknown, { effect: "none", detail: server }));
      },
    };
  }

  /** Each enabled server's tools, which a bot is given whole as `<server>-*`; one not connected now is offline. */
  public toolGroups(): ToolGroup[] {
    return Object.entries(this.config.mcpServers)
      .filter(([, server]) => server.enable !== false)
      .map(([name]) => ({
        name,
        tools: this.registeredTools.filter((entry) => entry.serverName === name).map((entry) => entry.tool.name),
        ...(this.states.get(name)?.status === "connected" ? {} : { offline: true as const }),
      }));
  }

  /** One skill per server with a tool this conversation may use: its tools, and what the server says about itself. */
  private serverSkills(offered: ReadonlySet<string>): ModuleSkill[] {
    const byServer = new Map<string, McpToolEntry[]>();
    for (const entry of this.registeredTools) {
      if (offered.has(entry.tool.name)) byServer.set(entry.serverName, [...(byServer.get(entry.serverName) ?? []), entry]);
    }
    return [...byServer].map(([server, entries]) => {
      const info = this.servers.get(server) ?? {};
      const label = info.title?.trim() || server;
      const summary = info.description?.trim() || info.instructions?.trim().split("\n")[0]?.trim();
      return {
        name: mcpSkillName(server),
        description: bounded(
          summary || `MCP 服务器 ${label} 的工具：${entries.map((entry) => entry.upstreamToolName).join("、")}`,
          MCP_SKILL_DESCRIPTION_CHARS,
        ),
        instructions: [
          `# ${label}`,
          ...(info.instructions?.trim() ? [info.instructions.trim()] : []),
          `工具：${entries.map((entry) => entry.tool.name).join("、")}`,
          MCP_ARTIFACT_GUIDANCE,
          ...(entries.some((entry) => entry.requiresConfirmation) ? [MCP_CONFIRMATION_GUIDANCE] : []),
        ].join("\n\n"),
        tools: entries.map((entry) => entry.tool.name),
        external: true,
      };
    });
  }
  public async start(): Promise<void> {
    log.info("service.starting", { servers: Object.keys(this.config.mcpServers).length });
    for (const [name, server] of Object.entries(this.config.mcpServers)) {
      if (server.enable === false) {
        log.info("server.disabled", { server: name });
        continue;
      }
      await this.attach(name);
    }
    this.publishAgentPlugin();
    log.info("service.started", { tools: this.registeredTools.length });
  }

  public async stop(): Promise<void> {
    log.info("service.stopping");
    this.disposeAgentPlugin?.();
    this.disposeAgentPlugin = undefined;
    const clients = [...this.clients];
    const transports = [...this.transports];
    this.clients.clear();
    this.transports.clear();
    for (const [name, client] of clients) await this.close(name, client, transports.find(([other]) => other === name)?.[1]);
    log.info("service.stopped");
  }

  /** Each configured server as the bot reads it: whether it runs, since when, its last error and what it wrote to stderr. */
  public serverStates(): McpServerState[] {
    return Object.entries(this.config.mcpServers).map(([name, server]) => {
      const state = this.states.get(name);
      return {
        name,
        type: server.type,
        status: server.enable === false ? "disabled" : (state?.status ?? "failed"),
        ...(state ? { since: new Date(state.since).toISOString() } : {}),
        ...(state?.error ? { error: state.error } : {}),
        tools: this.registeredTools.filter((entry) => entry.serverName === name).map((entry) => entry.tool.name),
        stderr: state?.stderr ?? [],
      };
    });
  }

  /**
   * Starts a server anew from its configuration: the bot does it after it changed the server's script or settings. Its
   * running process ends first. Conversations that hold its tools use the new connection from their next call.
   */
  public async restart(name: string): Promise<McpServerState> {
    const server = this.config.mcpServers[name];
    if (!server) throw new AppError(MCP_ERRORS.mcp_server_unknown, { effect: "none", detail: name });
    if (server.enable === false) throw new AppError(MCP_ERRORS.mcp_server_disabled, { effect: "none", detail: name });
    const client = this.clients.get(name);
    const transport = this.transports.get(name);
    this.clients.delete(name);
    this.transports.delete(name);
    if (client) await this.close(name, client, transport);
    log.info("server.restarting", { server: name });
    await this.attach(name);
    this.publishAgentPlugin();
    return this.serverStates().find((state) => state.name === name)!;
  }

  /** Connects a server and lists its tools; a failure is the server's state, with its reason, until it is started again. */
  private async attach(name: string): Promise<void> {
    const state: ServerStateRecord = { status: "failed", since: this.clock.now(), stderr: [] };
    this.states.set(name, state);
    const stderr = (line: string) => {
      log.info("server.stderr", { server: name, line });
      state.stderr.push(line);
      if (state.stderr.length > MCP_STDERR_LINES) state.stderr.splice(0, state.stderr.length - MCP_STDERR_LINES);
    };
    try {
      const { client, transport } = await connectMcpServer(name, this.config.mcpServers[name]!, stderr);
      this.transports.set(name, transport);
      this.clients.set(name, client);
      log.info("server.connected", { server: name });
      // A server that ends on its own (its process exited) stays down, with what it last wrote, until it is started again.
      client.onclose = () => {
        if (this.clients.get(name) !== client) return;
        this.clients.delete(name);
        this.transports.delete(name);
        Object.assign(state, { status: "exited", since: this.clock.now(), error: "连接已断开（stdio 服务器的进程已退出）" });
        log.warn("server.exited", { server: name });
      };
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        try {
          await this.refreshServerTools(name, client);
          this.publishAgentPlugin();
        } catch (error) {
          log.warn("server.refresh_failed", { server: name, ...errorFields(error) });
        }
      });
      await this.refreshServerTools(name, client);
      Object.assign(state, { status: "connected", since: this.clock.now(), error: undefined });
    } catch (error) {
      Object.assign(state, { status: "failed", since: this.clock.now(), error: failureReason(error) });
      log.warn("server.connect_failed", { server: name, ...errorFields(error) });
    }
  }

  private async close(name: string, client: Client, transport: McpClientTransport | undefined): Promise<void> {
    try {
      await client.close();
      log.info("server.closed", { server: name });
    } catch (error) {
      log.warn("server.close_failed", { server: name, ...errorFields(error) });
    }
    try {
      await transport?.close();
    } catch (error) {
      log.warn("transport.close_failed", { server: name, ...errorFields(error) });
    }
  }

  private publishAgentPlugin() {
    this.registeredTools = [...this.registry.values()]
      .flatMap((tools) => Object.values(tools))
      .sort((left, right) => left.tool.name.localeCompare(right.tool.name));
    for (const entry of this.registeredTools) {
      log.info("tool.registered", { tool: entry.tool.name, confirmation: entry.requiresConfirmation });
    }
    this.disposeAgentPlugin?.();
    this.disposeAgentPlugin = this.host.publish(this);
  }

  private async refreshServerTools(name: string, client: Client) {
    const version = client.getServerVersion();
    const instructions = client.getInstructions();
    this.servers.set(name, {
      ...(version?.title ? { title: version.title } : {}),
      ...(version?.description ? { description: version.description } : {}),
      ...(instructions ? { instructions } : {}),
    });
    const resp = await client.listTools();
    const tools = resp.tools;
    log.info("server.tools_listed", { server: name, tools: tools.map((t) => t.name) });

    const entries: Record<string, McpToolEntry> = {};
    const usedExposedNames = new Set<string>();
    const only = this.config.mcpServers[name]?.tools;
    const excluded = this.config.mcpServers[name]?.excludeTools ?? [];
    for (const tool of tools) {
      if ((only?.length && !only.includes(tool.name)) || excluded.includes(tool.name)) continue;
      const exposedName = uniqueToolName(safeToolName(`${name}-${tool.name}`), usedExposedNames);
      const readOnly = tool.annotations?.readOnlyHint === true;
      entries[tool.name] = {
        serverName: name,
        upstreamToolName: tool.name,
        requiresConfirmation: this.config.mcpServers[name]?.requireConfirmation !== false && classifyToolRisk(tool.name, tool.description) === "side-effect",
        tool: {
          name: exposedName,
          // A tool its server declares read-only reads; any other writes.
          capability: {
            platforms: PLATFORMS.map((platform) => platform.id),
            executionKind: readOnly ? "read" : "service",
          },
          description: tool.description,
          inputSchema: jsonSchema(tool.inputSchema),
          execute: async (params: unknown, options?: AgentToolExecuteContext): Promise<McpToolOutput> => {
            const failed = readOnly ? MCP_ERRORS.mcp_call_failed_readonly : MCP_ERRORS.mcp_call_failed;
            // The server's connection now, not the one the tool was listed on: a restarted server serves every conversation.
            const current = this.clients.get(name);
            if (!current) {
              const state = this.states.get(name);
              return {
                ...toToolResult(new AppError(failed, { effect: "none" })),
                reason: `服务器 ${name} 没有在运行（${state?.status ?? "failed"}）：${state?.error ?? "未连接"}`,
              };
            }
            let result: Awaited<ReturnType<Client["callTool"]>>;
            try {
              // No time limit of the SDK's own (60 s by default): a call ends when it answers or its turn is cancelled.
              result = await current.callTool({ name: tool.name, arguments: structuredClone(params as Record<string, unknown>) }, undefined, {
                timeout: LONGEST_TIMER_MS,
                ...(options?.abortSignal ? { signal: options.abortSignal } : {}),
              });
            } catch (cause) {
              // Whether the server acted is unknown. The model reads why, to fix the server or its call.
              const error = new AppError(failed, { effect: "unknown", cause });
              log.warn("tool.call_failed", { tool: exposedName, server: name, ...errorFields(error) });
              return { ...toToolResult(error), reason: failureReason(cause) };
            }
            // The server answered, but with `isError`: the tool itself failed, which is not a success. Its own text is the
            // tool's answer, as on success, so the model sees it (redacted) to correct its call (MCP spec).
            if (result.isError === true) {
              const serverMessage = describeContent(result.content);
              log.warn("tool.reported_error", { tool: exposedName, server: name, upstream: serverMessage });
              return { ...toToolResult(new AppError(MCP_ERRORS.mcp_tool_failed, { effect: "unknown" })), serverMessage: redact(serverMessage) };
            }
            return result.content as Array<McpToolOutputBlock>;
          },
        } satisfies AgentTool,
      };
    }
    this.registry.set(name, entries);
  }

  /** Wraps side-effect tools with the pre-upstream confirmation gate; read-only tools stay untouched. */
  private withConfirmationGate(entry: McpToolEntry, scope: ChannelContext): AgentTool {
    if (!entry.requiresConfirmation) {
      return entry.tool;
    }

    return {
      ...entry.tool,
      execute: (input: unknown, options: AgentToolExecuteContext) => this.runConfirmationGate(entry, scope, input, options),
    };
  }

  /**
   * A call that may change something outside runs only once it is approved: always (the owner's rule for the tool), on
   * the console's card, or in the chat with `确认 <短码>` from whoever asked for it. The request is kept in Core, so a
   * restart or a new runtime forgets none.
   */
  private async runConfirmationGate(entry: McpToolEntry, scope: ChannelContext, input: unknown, options: AgentToolExecuteContext): Promise<McpToolOutput> {
    const approvals = this.host.approvals;
    const run = async () => ((await entry.tool.execute(input, options)) ?? []) as McpToolOutput;
    if (approvals.allowed(entry.serverName, entry.upstreamToolName)) return run();

    let argsHash: string;
    try {
      argsHash = hashArgs(input);
    } catch (cause) {
      log.warn("confirmation.args_unhashable", { tool: entry.tool.name, ...errorFields(cause) });
      return confirmationUnavailableOutput(entry.tool.name, "args-unhashable", "调用参数无法规范化，无法建立参数绑定");
    }

    const observation = inspectLatestConfirmationInput(options?.messages);
    const actorId = observation.latest?.actorId;
    const request = {
      context: scope,
      channel: channelStorageDirectory(scope),
      ...(actorId ? { actorId } : {}),
      subject: { server: entry.serverName, tool: entry.upstreamToolName, name: entry.tool.name, args: input },
    };
    const live = approvals.current(request);
    const provided = observation.code;
    const trace = {
      tool: entry.tool.name,
      argsHash: argsHash.slice(0, 12),
      actorId,
      currentCarriers: observation.carriers.slice(-8).map((carrier) => ({
        carrier: carrier.carrier,
        ...(carrier.platformMessageId ? { platformMessageId: carrier.platformMessageId } : {}),
        ...(carrier.agentMessageId ? { agentMessageId: carrier.agentMessageId } : {}),
        ...(carrier.actorId ? { actorId: carrier.actorId } : {}),
        codeState: carrier.codeState,
      })),
      approval: live?.id,
      approvalStatus: live?.status,
      pendingActorId: live?.actorId,
      codeMatches: provided !== undefined && provided === live?.code,
    };
    log.debug("confirmation.binding", trace);

    if (live?.status === "approved") {
      if (!approvals.use(live.id)) return confirmationRequiredOutput(entry, approvals.request(request), "stale-pending");
      log.info("confirmation.accepted", { tool: entry.tool.name, approval: live.id, via: live.decidedVia });
      return run();
    }

    if (live && provided === live.code) {
      // Only whoever asked for the call may approve it in the chat; a message whose sender is unknown approves nothing.
      if (live.actorId !== undefined && actorId === undefined) {
        log.debug("confirmation.blocked", { ...trace, reason: "trusted-actor-unavailable" });
        return confirmationUnavailableOutput(entry.tool.name, "trusted-actor-unavailable", "当前消息没有可信发送者身份，无法消费已绑定到具体发送者的确认");
      }
      if (live.actorId === undefined || live.actorId === actorId) {
        await approvals.decide(live.id, "approve", "chat");
        if (approvals.use(live.id)) {
          log.info("confirmation.accepted", { tool: entry.tool.name, approval: live.id, via: "chat" });
          return run();
        }
      }
      log.debug("confirmation.blocked", { ...trace, reason: "actor-mismatch" });
      return confirmationRequiredOutput(entry, live, "actor-mismatch");
    }

    const pending = live ?? approvals.request(request);
    const reason = provided === undefined ? "awaiting-confirmation" : "short-code-mismatch";
    log.debug("confirmation.blocked", { ...trace, reason });
    return confirmationRequiredOutput(entry, pending, reason);
  }
}

function confirmationRequiredOutput(entry: McpToolEntry, pending: ApprovalRecord, reason: ConfirmationBlockReason): Array<McpToolOutputBlock> {
  const lines = [
    "confirmation_required",
    `工具 ${entry.tool.name}（MCP server: ${entry.serverName}）可能产生外部副作用，本次调用没有执行，上游未被请求。`,
    `reason: ${reason}`,
    `确认短码: ${pending.code}（仅可使用一次）`,
    `可以由${pending.actorId ? "提出请求的人" : "用户"}在同一频道回复精确的「确认 ${pending.code}」，也可以由主人在控制台的审批卡片上批准或拒绝；控制台的决定会通知你，批准后用完全相同的参数再调用一次。`,
    "在获准并执行之前，不得声称已下单、已支付、已取消或已完成。",
  ];
  return [{ type: "text", text: lines.join("\n") }];
}

function confirmationUnavailableOutput(toolName: string, reason: ConfirmationBlockReason, detail: string): Array<McpToolOutputBlock> {
  const lines = [
    "confirmation_unavailable",
    `工具 ${toolName} 无法建立确认绑定（reason: ${reason}）：${detail}。`,
    "本次调用没有执行，上游未被请求；不要重复尝试该调用。",
  ];
  return [{ type: "text", text: lines.join("\n") }];
}

/** The conversation's key as the instance tools show it; a scope without one matches no limited server. */
function conversationKey(scope: ChannelContext): string | undefined {
  try {
    return channelStorageDirectory(scope);
  } catch {
    return undefined;
  }
}

function safeToolName(name: string): string {
  const normalized = name.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^[_-]+|[_-]+$/g, "");
  return normalized || "mcp";
}

/** A skill name (lowercase letters, digits, single hyphens) from a server's configured name. */
function mcpSkillName(server: string): string {
  const name = server
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  return name || "mcp";
}

function bounded(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

function uniqueToolName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }

  let suffix = 2;
  while (used.has(`${base}_${suffix}`)) {
    suffix += 1;
  }

  const unique = `${base}_${suffix}`;
  used.add(unique);
  return unique;
}

/**
 * Pictures a server returns are kept as artifacts (their URIs in the result), and a model that takes images sees them
 * in the turn, as with the built-in tools.
 */
function wrapToolWithArtifacts(tool: AgentTool, artifacts: ArtifactStore, runtime: ChannelPluginSetupContext | undefined): AgentTool {
  const writer = artifacts.forTool(tool.name);
  const preview = runtime?.imagePreview?.mode === "native" ? runtime.imagePreview : undefined;
  return {
    ...tool,
    execute: async (input: unknown, options: AgentToolExecuteContext) => {
      const output = (await tool.execute!(input, options)) as McpToolOutput;
      if (preview && Array.isArray(output)) {
        const frames = output.flatMap((block) => {
          const mediaType = typeof block?.mimeType === "string" ? block.mimeType.toLowerCase() : undefined;
          const bytes =
            block?.type === "image" && typeof block.data === "string" && mediaType && SUPPORTED_IMAGE_MIMES[mediaType] ? decodeInlineImage(block.data) : null;
          return bytes ? [{ bytes, mediaType: mediaType!, label: `${tool.name} image` }] : [];
        });
        if (frames.length) preview.preview({ toolCallId: options.toolCallId, turnId: options.turnId, frames, signal: options.abortSignal });
      }
      return output;
    },
    toModelOutput: async (options) => {
      const { output, toolCallId } = options as { output: McpToolOutput; toolCallId: string };
      // A failed call is the registered failure object, not content blocks.
      if (output && !Array.isArray(output)) return { type: "json" as const, value: output as never };
      if (!output || output.length === 0) {
        return { type: "text" as const, value: "" };
      }

      const lines: string[] = [];
      for (const block of output) {
        if (!block || typeof block !== "object") {
          lines.push("[不支持的内容块：unknown]");
          continue;
        }
        if (block.type === "text") {
          lines.push(compactJsonText(block.text ?? ""));
          continue;
        }

        const mediaType = typeof block.mimeType === "string" ? block.mimeType.toLowerCase() : undefined;
        if (block.type === "image" && typeof block.data === "string" && mediaType !== undefined && SUPPORTED_IMAGE_MIMES[mediaType]) {
          const bytes = decodeInlineImage(block.data);
          if (!bytes) {
            lines.push("[图片资源：数据无效]");
            continue;
          }
          try {
            const uri = await writer.put(bytes, { mediaType, filename: "mcp-image" });
            lines.push(`[图片：${uri}（${mediaType}，${formatBytes(bytes.byteLength)}）]`);
          } catch (cause) {
            log.warn("artifact.write_failed", { tool: tool.name, ...errorFields(cause) });
            lines.push("[图片资源：持久化失败]");
          }
          continue;
        }
        // Unknown or unsupported blocks become bounded descriptions, never opaque JSON.
        lines.push(`[不支持的内容块：${block.type}]`);
      }

      // Whole: Core's output budget shows the model a marked preview of a long result and keeps all of it for read_tool_output.
      const value = lines.join("\n").trim();
      const frames = preview ? (runtime?.imageProjection.getFrames(toolCallId) ?? []) : [];
      if (!frames.length) return { type: "text" as const, value };
      return {
        type: "content" as const,
        value: [
          { type: "text" as const, text: value },
          ...frames.map((frame) => ({ type: "image-data" as const, data: Buffer.from(frame.bytes).toString("base64"), mediaType: frame.mediaType })),
        ],
      };
    },
  };
}

/**
 * A text block that is JSON, without its indentation and its empty fields (null, "", [] and {} values of an object):
 * servers pretty-print and fill in every field of a schema. Array items keep their places. Any other text is kept as it is.
 */
function compactJsonText(text: string): string {
  if (!/^\s*[[{]/.test(text)) return text;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return text;
  }
  return JSON.stringify(withoutEmpty(value) ?? {});
}

function withoutEmpty(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutEmpty(item) ?? null);
  if (!value || typeof value !== "object") return value === "" ? undefined : value;
  const kept = Object.entries(value).flatMap(([key, item]) => {
    const compact = withoutEmpty(item);
    return compact === undefined ||
      compact === null ||
      (Array.isArray(compact) && !compact.length) ||
      (typeof compact === "object" && !Object.keys(compact).length)
      ? []
      : [[key, compact] as const];
  });
  return kept.length ? Object.fromEntries(kept) : undefined;
}

function decodeInlineImage(data: string): Uint8Array | null {
  if (data.length === 0) return null;
  const bytes = decodeBase64(data);
  return bytes && bytes.byteLength > 0 ? bytes : null;
}

function formatBytes(length: number): string {
  if (length >= 1024 * 1024) return `${(length / (1024 * 1024)).toFixed(1)} MiB`;
  if (length >= 1024) return `${(length / 1024).toFixed(1)} KiB`;
  return `${length} B`;
}

/** The text of an `isError` answer, bounded. */
/** Why a connection or call failed, as the bot reads it: the error's own message, redacted. */
function failureReason(error: unknown): string {
  const detail = error instanceof AppError ? error.detail : undefined;
  return redact(detail ?? (error instanceof Error ? error.message : String(error)));
}

function describeContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      block && typeof block === "object" && (block as { type?: unknown }).type === "text" ? [String((block as { text?: unknown }).text ?? "")] : [],
    )
    .join("\n");
}
