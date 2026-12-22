import { readFile, mkdir, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { URL } from "node:url";

import { EphemeralImageProjectionStore, type AgentPluginRuntime } from "@yesimbot/agent-runtime";
import { SANDBOX_DEVICE_ID, uuid, workspaceOwnerKey, type ConversationIdentity, type ToolDescriptor } from "@yesimbot/contracts";
import { AppError, contentHash, logger, resolveInside, type Clock, type Logger } from "@yesimbot/foundation";
import type { LanguageModel } from "ai";

import type { ChatAccount } from "../accounts.js";
import type { ChannelPlugin, ChannelPluginSetupContext } from "../agents/index.js";
import { CONVERSATION_PROFILE } from "../agents/profile.js";
import type { ChannelContext } from "../channels/index.js";
import type { CoreService } from "../core.js";
import { type ChannelResources, RESOURCE_ERRORS, resourceError, type ResourceLocation, type ResourceReader } from "../resources/index.js";
import type { SkillfulPlugin } from "../skills/index.js";
import { createToolPolicyHooks, guardToolPolicy, hasAllowedTools, toolAllowed } from "../tool-policy.js";
import { createAnnotateTool } from "./annotate.js";
import { createBashToolSet } from "./bash-tool.js";
import { ComputerSwitchStore, computerSelectionBasis, createComputerSwitchTool } from "./computer-switch.js";
import { computerGuidance, createWorkspaceComputerTools, selectedComputer } from "./computer.js";
import {
  computerPlacePrompt,
  createDeviceEditTool,
  createDeviceFileTools,
  DeviceFileState,
  deviceFileSize,
  projectFilesPrompt,
  readDeviceFile,
} from "./device-files.js";
import { WORKSPACE_ERRORS } from "./errors.js";
import { normalizeMounts, type NormalizedMountSpec } from "./mounts.js";
import { formatBashInstructions, formatWorkspacePrompt } from "./prompt.js";
import { realPath } from "./real-path.js";
import { createRenderTool, RenderFileError, type WorkspaceFileReader } from "./render.js";
import { sandboxDevice } from "./sandbox-device.js";
import { DEFAULT_BASH_TIMEOUT_SECONDS, type MountSpec, type SandboxBashConfig, type WorkspacePluginConfig } from "./types.js";
import { parseWorkspaceUri, pinWorkspaceUris, type WorkspaceRef } from "./workspace-uri.js";
import { type SandboxWorkspaceConfig, Workspace } from "./workspace.js";

const WORKSPACE_SCHEME_PROMPT =
  'workspace:///relative/path 是当前会话工作区文件的对外引用。未绑定电脑时对应内置沙箱 /home/workspace/relative/path；绑定电脑后对应你正在用的那台电脑的工作目录（各会话共用），交出去时会自动带上电脑，写成 workspace://<电脑 ID>/relative/path，在哪里读都指向那台电脑。电脑文件工具使用相对路径；内置沙箱 read_file/bash 使用 /home/workspace/... 路径。命令工具不接受 workspace:// 形式。把工作区文件发出去时可用作 img/file 的 src，例如 <img src="workspace:///out/chart.png"/>。';

/** The part of Core's `ctx.yesimbot` the workspace uses. */
export type WorkspaceHost = Pick<CoreService, "config" | "identity" | "devices" | "resource" | "model" | "skills"> & {
  readonly agent: Pick<CoreService["agent"], "use">;
};

export interface WorkspaceServiceDeps {
  readonly host: WorkspaceHost;
  /** The state base directory; relative paths in the config resolve against it. */
  readonly baseDir: string;
  readonly clock: Clock;
  readonly logger?: Logger;
}

/**
 * The workspace capability, sandboxed bash files, device files and the computer tools, the operator's skills mounted
 * read-only at `/skills/<name>`, and the `workspace://` reader. The extension gives it Core's service, the data
 * directory and a clock.
 */
export class WorkspaceService implements ChannelPlugin {
  public readonly id = "core";
  public config: WorkspacePluginConfig;

  private readonly log: Logger;

  private workspaces = new Map<string, Workspace>();
  private sandbox?: SandboxBashConfig;
  private normalizedMounts?: readonly NormalizedMountSpec[];
  private resourceBindings = new WeakMap<
    ChannelResources,
    { root: string; conversation: ConversationIdentity; scope: ChannelContext; device?: () => string }
  >();
  /** The computer the bot switched to itself; loaded at start. */
  private switches?: ComputerSwitchStore;
  private disposeAgentPlugin?: () => void;
  private disposeReaders: Array<() => void> = [];

  constructor(
    private readonly deps: WorkspaceServiceDeps,
    config: WorkspacePluginConfig,
  ) {
    this.config = config;
    this.log = deps.logger ?? logger("yesimbot.workspace");
  }

  public async start(): Promise<void> {
    this.log.info("workspace.starting");

    const sandbox = this.getSandboxConfig();
    if (this.config.computer) {
      if (this.config.computer.deviceId) uuid.parse(this.config.computer.deviceId);
    }
    await mkdir(this.sharedRoot(), { recursive: true });
    const userMounts: MountSpec[] = [...(sandbox?.mounts ?? [])];
    assertNoSkillMountOverlap(userMounts);
    // Core reads the skills (skill://); their scripts run from here.
    const skillMounts: MountSpec[] = this.deps.host.skills
      .list()
      .map((skill) => ({ source: skill.directory, target: `/skills/${skill.name}`, mode: "ro" as const }));
    const requestedMounts = [...userMounts, ...skillMounts];
    const mounts = await normalizeMounts(requestedMounts, this.deps.baseDir);
    this.log.info("sandbox.mounts", { mounts });
    const switches = new ComputerSwitchStore(
      resolve(this.deps.baseDir, this.deps.host.config.basePath || "data/yesimbot", "computer-switch.json"),
      computerSelectionBasis(this.config.computer),
      this.deps.clock,
    );
    await switches.load();

    // Nothing is awaited from here on: changed settings take over from the running ones at once.
    this.withdraw();
    this.normalizedMounts = mounts;
    this.sandbox = sandbox;
    this.switches = switches;
    this.disposeReaders.push(
      this.deps.host.devices.useBuiltIn(
        sandboxDevice((conversation) => {
          const root = this.conversationRoot(conversation);
          return { root, shared: this.sharedRoot(), workspace: () => this.workspaceAt(root) };
        }, this.deps.clock),
      ),
    );
    const workspaceReader: ResourceReader = {
      scheme: "workspace",
      prompt: WORKSPACE_SCHEME_PROMPT,
      setup: (resources, uri, options) => this.openWorkspace(resources, uri, options),
      locate: (resources, uri, options) => this.locateWorkspace(resources, uri, options),
    };
    this.disposeReaders.push(this.deps.host.resource.use(workspaceReader));
    this.disposeAgentPlugin = this.deps.host.agent.use(this);
    this.disposeReaders.push(this.deps.host.devices.useWorkspaceResolver((_scope, bot) => this.currentComputer(bot), switches));
    this.log.info("workspace.started");
  }

  /** Takes changed settings and skills; a command already running ends in the sandbox it started in. */
  public async reconfigure(config: WorkspacePluginConfig): Promise<void> {
    this.config = config;
    await this.start();
  }

  /**
   * The computer a bot uses now (`bot`: a 普通 bot; absent: the main bot): the owner's choice, unless that bot switched
   * computers since. Without an owner's choice there is none.
   */
  private currentComputer(bot?: string): string | undefined {
    const configured = selectedComputer(this.config.computer);
    return configured && (this.switches?.current(bot)?.deviceId ?? configured);
  }

  public async setup(scope: ChannelContext, bot?: ChatAccount, runtime?: ChannelPluginSetupContext): Promise<SkillfulPlugin | null> {
    const sandbox = this.sandbox;
    if (!sandbox) return null;
    // Whether there is a computer at all decides the tool set; which one is read at call time.
    const deviceId = selectedComputer(this.config.computer);
    // A 子 bot's task works on the computer it was given, whatever the bot switched to since, or on none.
    const own = runtime?.computer;
    const ownBot = runtime?.bot;
    const current = () => own ?? this.currentComputer(ownBot) ?? deviceId!;
    const accessScope = scope.selfId === undefined && bot ? { ...scope, selfId: bot.selfId } : scope;
    const resources = await this.deps.host.resource.get(accessScope);
    const conversation = await this.deps.host.identity.conversation(accessScope);
    const root = this.conversationRoot(conversation);
    // The channel's files are read where its own chat works: a background task (a 子 bot on its own computer) sets up
    // over the same channel and must not move them, or the chat's next file is looked for on the task's computer
    // (production 2026-12-12). A task binds only a channel no chat has bound yet.
    const { speaks } = runtime?.profile ?? CONVERSATION_PROFILE;
    if (speaks || !this.resourceBindings.has(resources)) {
      this.resourceBindings.set(resources, {
        root,
        conversation,
        scope: accessScope,
        ...(deviceId ? { device: current } : {}),
      });
    }
    const imageProjection = runtime?.imageProjection ?? new EphemeralImageProjectionStore();
    // Eligibility does not imply that the selected computer implements every desktop method.
    const granted = (name: string) => toolAllowed(conversation, { name, pluginId: this.id, contexts: ["direct", "group"] });
    // The conversation's chat model can change between turns; computer tools read it at call time.
    let currentModel: (() => LanguageModel) | undefined;
    // A 子 bot given no computer gets no computer tools, and no screen guidance.
    const computerTools =
      this.config.computer && own !== null
        ? createWorkspaceComputerTools(
            this.deps.host.devices,
            accessScope,
            this.config.computer,
            imageProjection,
            granted,
            () => currentModel?.(),
            runtime?.nativeImageInput,
            current,
            this.deps.clock,
            resources.artifacts,
          )
        : [];
    const init = (runtime: AgentPluginRuntime) => {
      currentModel = () => runtime.getModel();
    };
    const screenGuidance = computerGuidance(computerTools.map((tool) => tool.name));
    const switchTool =
      deviceId && own === undefined && computerTools.length && this.switches && granted("computer_switch")
        ? [createComputerSwitchTool(this.deps.host.devices, this.switches, current, () => selectedComputer(this.config.computer), ownBot)]
        : [];
    // How to operate the computer. The main conversation reads it as the computer skill, which brings the computer
    // tools; a computer or schedule task, whose work this is, has both from the start.
    const computerRules = [
      "文件工具和命令都作用于当前使用的那台电脑；云端沙箱也算一台，只有文件和命令，没有浏览器和桌面。各台之间的文件不会自动同步。",
      screenGuidance,
      switchTool.length ? "computer_switch 可以查看可用的电脑（包括云端沙箱）是否在线，并在需要时把你自己换到另一台，不影响其他 bot。" : "",
    ].filter(Boolean);
    const computerSkill =
      speaks && computerTools.length
        ? [
            {
              name: "computer",
              description: "直接操作已绑定的电脑：执行命令、管理后台命令，操作电脑上的浏览器和桌面程序，看屏幕；在各台电脑和云端沙箱之间切换。",
              instructions: ["# 操作电脑", ...computerRules].join("\n\n"),
              tools: [...computerTools, ...switchTool].map((tool) => tool.name),
            },
          ]
        : [];
    const computerPrompt = computerSkill.length ? "要看电脑屏幕或操作电脑时，用 computer 技能。" : computerRules.join("");
    if (deviceId) {
      // One record of what this runtime has read, shared by the file tools so edits are checked against it.
      const fileState = new DeviceFileState(this.deps.host.devices, this.deps.clock);
      const tools = [
        ...createDeviceFileTools(this.deps.host.devices, accessScope, current, fileState, resources),
        createDeviceEditTool(this.deps.host.devices, accessScope, current, fileState),
        ...computerTools,
        ...switchTool,
        ...(this.config.rendererUrl
          ? [
              createRenderTool(this.config.rendererUrl, resources, this.renderFileReader(resources, current)),
              createAnnotateTool(this.config.rendererUrl, resources),
            ]
          : []),
      ];
      const descriptors: ToolDescriptor[] = tools.map((tool) => ({ name: tool.name, pluginId: this.id, contexts: ["direct", "group"] }));
      const policy = createToolPolicyHooks(conversation, descriptors);
      return {
        name: "workspace",
        init,
        tools: guardToolPolicy(tools, conversation, descriptors),
        skills: computerSkill,
        filterTools: policy.filterTools,
        // A file named without its computer is on the one this run uses: pinned to it, the reference holds wherever it
        // goes (a task's report read in the chat, a chat whose computer changed since).
        beforeToolCall: async (call, context) => {
          const decision = await policy.beforeToolCall!(call, context);
          if (decision && decision.type !== "allow") return decision;
          const args = pinWorkspaceUris(call.args, current());
          return args === call.args ? decision : { type: "replace", args };
        },
        // Only what this conversation can use: a group gets neither the files nor the computer (user, 2026-11-18).
        appendSystemPrompt: async () => {
          if (!hasAllowedTools(conversation, descriptors) || !(granted("list_files") || computerTools.length > 0)) return undefined;
          const files = `${await computerPlacePrompt(fileState, current())}list_files 不带路径列出这个目录。里面的文件用相对路径，通过 workspace:///path 引用。`;
          if (!computerTools.length) return files + (await projectFilesPrompt(fileState, current()));
          return `${files}目录为空不代表电脑没有文件或无法查看屏幕，不能用文件列表代替屏幕观察。${await projectFilesPrompt(fileState, current())}${computerPrompt}`;
        },
        onTurnFinish: (_result, context) => imageProjection.clearTurn(context.turnId),
        stop: () => imageProjection.clearAll(),
      };
    }
    const descriptors: ToolDescriptor[] = [
      "bash",
      "read_file",
      "write_file",
      "edit_file",
      ...(this.config.rendererUrl ? ["render", "annotate_image"] : []),
      ...computerTools.map((tool) => tool.name),
    ].map((name) => ({ name, pluginId: this.id, contexts: ["direct", "group"] }));
    const hooks = createToolPolicyHooks(conversation, descriptors);
    return {
      name: "workspace",
      init,
      ...hooks,
      skills: computerSkill,
      tools: async () => {
        const workspace = await this.workspaceAt(root);
        const tools = await createBashToolSet({
          backend: workspace.backend,
          destination: workspace.destination,
          instructions: formatBashInstructions(workspace),
        });
        if (this.config.rendererUrl)
          tools.push(
            createRenderTool(this.config.rendererUrl, resources, this.renderFileReader(resources)),
            createAnnotateTool(this.config.rendererUrl, resources),
          );
        tools.push(...computerTools);
        return guardToolPolicy(tools, conversation, descriptors);
      },
      appendSystemPrompt: async () => {
        const workspace = await this.workspaceAt(root);
        if (!hasAllowedTools(conversation, descriptors)) return [];
        // The workspace is for bash; a conversation without it hears only about what it can use.
        const bash = granted("bash");
        return bash || computerTools.length
          ? [...(bash ? [formatWorkspacePrompt(workspace)] : []), ...(computerTools.length ? [computerPrompt] : [])].filter(Boolean)
          : [];
      },
      onTurnFinish: (_result, context) => imageProjection.clearTurn(context.turnId),
      stop: () => imageProjection.clearAll(),
    } satisfies SkillfulPlugin;
  }

  public async stop(): Promise<void> {
    this.withdraw();
    this.sandbox = undefined;
    this.log.info("workspace.stopped");
  }

  private withdraw(): void {
    this.disposeAgentPlugin?.();
    this.disposeAgentPlugin = undefined;
    for (const dispose of this.disposeReaders.splice(0)) dispose();
    this.workspaces.clear();
  }

  /** The data directory the sandbox directories live in. */
  private dataDir(): string {
    return resolve(this.deps.baseDir, this.deps.host.config.basePath || "data/yesimbot");
  }

  /** A conversation's own sandbox directory, `/home/workspace` inside. */
  private conversationRoot(conversation: ConversationIdentity): string {
    return join(this.dataDir(), "workspaces", contentHash(workspaceOwnerKey({ kind: "conversation", conversation })));
  }

  /** The instance's shared sandbox directory, `/home/shared` inside every conversation's sandbox. */
  private sharedRoot(): string {
    return join(this.dataDir(), "shared-workspace");
  }

  /** The sandbox of the conversation whose directory is `root`, made on first use. */
  private async workspaceAt(root: string): Promise<Workspace> {
    const existing = this.workspaces.get(root);
    if (existing) return existing;
    if (!this.sandbox || !this.normalizedMounts) throw new AppError(WORKSPACE_ERRORS.workspace_not_started, { effect: "none" });
    const { sandbox } = this;
    const workspace = await Workspace.create(this.createWorkspaceConfig(root, sandbox, this.normalizedMounts));
    await workspace.init();
    // Made under settings that changed meanwhile: it serves this call only.
    if (this.sandbox === sandbox) this.workspaces.set(root, workspace);
    return workspace;
  }

  private resolveWorkspaceRoot(resources: ChannelResources): string {
    const binding = this.resourceBindings.get(resources);
    if (!binding) throw new AppError(WORKSPACE_ERRORS.workspace_identity_unavailable, { effect: "none" });
    return binding.root;
  }

  private createWorkspaceConfig(root: string, sandbox: SandboxBashConfig, mounts: readonly NormalizedMountSpec[]): SandboxWorkspaceConfig {
    const networkConfig = sandbox.enableNetwork ? { dangerouslyAllowFullInternetAccess: true } : undefined;
    return {
      root,
      shared: this.sharedRoot(),
      filesystem: { ...workspaceMountMaps(mounts) },
      bash: {
        network: networkConfig,
        python: sandbox.enablePython,
        javascript: sandbox.enableJavascript,
        timeoutMs: (sandbox.timeoutSeconds ?? DEFAULT_BASH_TIMEOUT_SECONDS) * 1000,
      },
      git: { network: networkConfig },
    };
  }

  private getSandboxConfig(): SandboxBashConfig {
    const bash = this.config.bash;
    return {
      mounts: (bash?.mounts ?? []).map((mount) => ({ ...mount })),
      enableNetwork: bash?.enableNetwork,
      enablePython: bash?.enablePython,
      enableJavascript: bash?.enableJavascript,
      timeoutSeconds: bash?.timeoutSeconds,
    };
  }

  private readableBinding(resources: ChannelResources) {
    const binding = this.resourceBindings.get(resources);
    if (!binding || !toolAllowed(binding.conversation, { name: "read_file", pluginId: this.id, contexts: ["direct", "group"] }))
      throw new AppError(WORKSPACE_ERRORS.workspace_read_denied, { effect: "none" });
    return binding;
  }

  private async openWorkspace(
    resources: ChannelResources,
    uri: URL,
    options: { signal: AbortSignal; maxBytes: number },
  ): Promise<{ bytes: Uint8Array; mediaType?: string; filename?: string }> {
    const binding = this.readableBinding(resources);
    const file = parseWorkspaceUri(uri.href);
    if (!file) throw new AppError(WORKSPACE_ERRORS.workspace_uri_invalid, { effect: "none", detail: "workspace" });
    const device = await this.fileDevice(binding, file);
    if (device)
      return {
        bytes: await readDeviceFile(this.deps.host.devices, binding.scope, device, file.path, { ...options, clock: this.deps.clock }).catch(deviceReadFailure),
        filename: basename(file.path),
      };
    const realFile = await this.workspaceFile(resources, file.path);
    const bytes = await readBoundedFile(realFile, options);
    return { bytes, filename: basename(realFile) };
  }

  /** A computer's file, which the web chat downloads from there; the cloud workspace's files are only copied. */
  private async locateWorkspace(resources: ChannelResources, uri: URL, options: { signal: AbortSignal }): Promise<ResourceLocation | undefined> {
    const binding = this.readableBinding(resources);
    if (!binding.device) return undefined;
    const file = parseWorkspaceUri(uri.href);
    if (!file) throw new AppError(WORKSPACE_ERRORS.workspace_uri_invalid, { effect: "none", detail: "workspace" });
    const device = (await this.fileDevice(binding, file))!;
    const size = await deviceFileSize(this.deps.host.devices, binding.scope, device, file.path, { ...options, clock: this.deps.clock }).catch(
      deviceReadFailure,
    );
    return { size, filename: basename(file.path) };
  }

  /**
   * The computer a file is on: the one its reference names, which must be one of the owner's, or else the one the
   * channel uses; none for the cloud workspace of an instance without computers, where a named one does not exist.
   */
  private async fileDevice(binding: { device?: () => string }, file: WorkspaceRef): Promise<string | undefined> {
    if (!file.device) return binding.device?.();
    if (!binding.device) throw new AppError(WORKSPACE_ERRORS.workspace_uri_invalid, { effect: "none", detail: "workspace" });
    if (file.device === SANDBOX_DEVICE_ID) return file.device;
    const known = (await this.deps.host.devices.list()).some((item) => item.deviceId === file.device && !item.revokedAt);
    if (!known) throw resourceError(RESOURCE_ERRORS.resource_not_found);
    return file.device;
  }

  /** The real host path of a workspace file; a path or link that leaves the workspace root is refused. */
  private async workspaceFile(resources: ChannelResources, relativePath: string): Promise<string> {
    const root = this.resolveWorkspaceRoot(resources);
    const realRoot = await realPath(root);
    const realFile = await resolveInside(root, relativePath, { links: "within" });
    if (realFile === realRoot) throw new AppError(WORKSPACE_ERRORS.workspace_path_escapes_root, { effect: "none" });
    return realFile;
  }

  /**
   * render's `path`: the same conversation workspace as read_file (the bound device's
   * isolated directory, or the cloud workspace root), never outside it.
   */
  private renderFileReader(resources: ChannelResources, current?: () => string): WorkspaceFileReader {
    return async (file, { signal, maxBytes }) => {
      const binding = this.readableBinding(resources);
      let device: string | undefined;
      try {
        // A file named without its computer is on the one this run uses.
        device = file.device ? await this.fileDevice(binding, file) : binding.device && (current?.() ?? binding.device());
      } catch {
        throw new RenderFileError("invalid_path");
      }
      const relativePath = file.path;
      if (device) {
        try {
          return await readDeviceFile(this.deps.host.devices, binding.scope, device, relativePath, {
            signal,
            maxBytes,
            clock: this.deps.clock,
          });
        } catch (error) {
          signal.throwIfAborted();
          throw new RenderFileError(error instanceof AppError && error.code === "workspace_device_file_too_large" ? "file_too_large" : "file_unavailable");
        }
      }
      let realFile: string;
      try {
        realFile = await this.workspaceFile(resources, relativePath);
      } catch (error) {
        const code = error instanceof AppError ? error.code : (error as NodeJS.ErrnoException).code;
        throw new RenderFileError(
          code === "path_missing" || code === "ENOENT" || code === "ENOTDIR"
            ? "file_not_found"
            : code && code !== "path_outside_root" && code !== "workspace_path_escapes_root"
              ? "file_unavailable"
              : "invalid_path",
        );
      }
      const metadata = await stat(realFile);
      if (!metadata.isFile()) throw new RenderFileError("file_not_found");
      if (metadata.size > maxBytes) throw new RenderFileError("file_too_large");
      return readBoundedFile(realFile, { signal, maxBytes });
    };
  }
}

async function readBoundedFile(filePath: string, options: { signal: AbortSignal; maxBytes: number }): Promise<Uint8Array> {
  const metadata = await stat(filePath);
  if (!metadata.isFile()) throw new AppError(WORKSPACE_ERRORS.workspace_resource_not_file, { effect: "none" });
  if (metadata.size > options.maxBytes) throw new AppError(WORKSPACE_ERRORS.workspace_resource_too_large, { effect: "none" });
  const bytes = new Uint8Array(await readFile(filePath, { signal: options.signal }));
  if (bytes.byteLength > options.maxBytes) throw new AppError(WORKSPACE_ERRORS.workspace_resource_too_large, { effect: "none" });
  return bytes;
}

function assertNoSkillMountOverlap(mounts: readonly MountSpec[]): void {
  for (const mount of mounts) {
    if (mount.target === "/skills" || mount.target.startsWith("/skills/")) {
      throw new AppError(WORKSPACE_ERRORS.workspace_skill_mount_reserved, { effect: "none", detail: mount.target });
    }
  }
}

function workspaceMountMaps(mounts: readonly NormalizedMountSpec[]): {
  persistPaths: Record<string, string>;
  readOnlyPaths: Record<string, string>;
  overlayPaths: Record<string, string>;
} {
  const result = { persistPaths: {} as Record<string, string>, readOnlyPaths: {} as Record<string, string>, overlayPaths: {} as Record<string, string> };
  for (const mount of mounts) {
    if (mount.mode === "rw") result.persistPaths[mount.target] = mount.source;
    if (mount.mode === "ro") result.readOnlyPaths[mount.target] = mount.source;
    if (mount.mode === "overlay") result.overlayPaths[mount.target] = mount.source;
  }
  return result;
}

/** A device read failure as the resource error a sender explains: too large and missing keep their meaning. */
function deviceReadFailure(error: unknown): never {
  const code = error instanceof AppError ? error.code : undefined;
  if (code === WORKSPACE_ERRORS.workspace_device_file_too_large) throw resourceError(RESOURCE_ERRORS.resource_too_large, { cause: error });
  if (code === WORKSPACE_ERRORS.workspace_device_file_not_found) throw resourceError(RESOURCE_ERRORS.resource_not_found, { cause: error });
  throw error;
}
