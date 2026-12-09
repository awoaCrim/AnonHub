import { isAbsolute, posix, relative, sep } from "node:path";

import { SANDBOX_DEVICE_ID, type ConversationIdentity, type DeviceInvocation, type OperationResult } from "@yesimbot/contracts";
import { LocalFilesDriver } from "@yesimbot/device-client";
import type { Clock } from "@yesimbot/foundation";
import type { BuiltInDevice } from "koishi-plugin-yesimbot/kernel";
import { z } from "zod/v4";

import { DEFAULT_WORKSPACE_MOUNT, SHARED_WORKSPACE_MOUNT } from "./mounts.js";
import { realPath } from "./real-path.js";
import type { Workspace } from "./workspace.js";

const execSchema = z.looseObject({ command: z.string().min(1), cwd: z.string().optional(), timeoutMs: z.number().int().optional() });

/** Where a conversation's sandbox lives on the host, and the sandbox itself. */
export interface SandboxPlace {
  /** The conversation's own directory, `/home/workspace` inside. */
  readonly root: string;
  /** The instance's shared directory, `/home/shared` inside. */
  readonly shared: string;
  readonly workspace: () => Promise<Workspace>;
}

/**
 * The cloud sandbox as a computer the bot switches to: the same file and command tools as on a paired computer.
 * Files are the conversation's own directory (relative paths, `/home/workspace/…`) and the instance's shared one
 * (`/home/shared/…`); commands run in the conversation's just-bash sandbox. It has no browser or desktop.
 */
export function sandboxDevice(place: (conversation: ConversationIdentity) => SandboxPlace, clock: Clock): BuiltInDevice {
  return {
    view: {
      deviceId: SANDBOX_DEVICE_ID,
      name: "云端沙箱",
      platform: "linux",
      capabilities: ["workspace.files", "computer.shell"],
      createdAt: 0,
      online: true,
      features: ["project-files", "file-upload-100m"],
      workspaceRoot: DEFAULT_WORKSPACE_MOUNT,
      projectRoots: [SHARED_WORKSPACE_MOUNT],
    },
    invoke: async (invocation, signal = new AbortController().signal) => {
      const sandbox = place(invocation.conversation);
      if (invocation.capability === "workspace.files") return files(sandbox, invocation, signal);
      if (invocation.capability === "computer.shell" && invocation.method === "exec") return exec(sandbox, invocation, signal, clock);
      return { status: "rejected", code: "capability_unavailable" };
    },
  };
}

async function files(sandbox: SandboxPlace, invocation: DeviceInvocation, signal: AbortSignal): Promise<OperationResult> {
  const input = invocation.input as { path?: unknown } | undefined;
  const path = typeof input?.path === "string" ? hostPath(sandbox, input.path) : undefined;
  if (path === null) return { status: "rejected", code: "path_outside_roots" };
  const driver = new LocalFilesDriver(sandbox.root, [sandbox.shared]);
  const method = driver.methods[invocation.method];
  if (!method) return { status: "rejected", code: "invalid_file_input" };
  const result = await method.execute({ ...invocation, input: path === undefined ? input : { ...input, path } }, signal);
  if (result.status !== "succeeded" || !result.output || typeof result.output !== "object" || !("path" in result.output)) return result;
  return { ...result, output: { ...result.output, path: await sandboxPath(sandbox, String(result.output.path)) } };
}

async function exec(sandbox: SandboxPlace, invocation: DeviceInvocation, signal: AbortSignal, clock: Clock): Promise<OperationResult> {
  const parsed = execSchema.safeParse(invocation.input);
  if (!parsed.success) return { status: "rejected", code: "invalid_shell_input" };
  const cwd = parsed.data.cwd ?? DEFAULT_WORKSPACE_MOUNT;
  const started = clock.now();
  const result = await (await sandbox.workspace()).executeCommand(parsed.data.command, { cwd, signal });
  return { status: "succeeded", output: { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, cwd, durationMs: clock.now() - started } };
}

/** A sandbox path as the file driver takes it: relative inside the conversation's directory, absolute inside the shared one; null outside both. */
function hostPath(sandbox: SandboxPlace, path: string): string | null {
  if (!path.startsWith("/")) return path;
  const inside = (mount: string) => (path === mount ? "" : path.startsWith(`${mount}/`) ? path.slice(mount.length + 1) : undefined);
  const own = inside(DEFAULT_WORKSPACE_MOUNT);
  if (own !== undefined) return own;
  const shared = inside(SHARED_WORKSPACE_MOUNT);
  if (shared !== undefined) return shared ? `${sandbox.shared}${sep}${shared.split("/").join(sep)}` : sandbox.shared;
  return null;
}

/** A host path the file driver answered with (a real path, links resolved), as the bot sees it in the sandbox. */
async function sandboxPath(sandbox: SandboxPlace, path: string): Promise<string> {
  for (const [root, mount] of [
    [sandbox.root, DEFAULT_WORKSPACE_MOUNT],
    [sandbox.shared, SHARED_WORKSPACE_MOUNT],
  ] as const) {
    const rest = relative(await realPath(root), path);
    if (!rest.startsWith("..") && !isAbsolute(rest)) return rest ? posix.join(mount, ...rest.split(sep)) : mount;
  }
  return path;
}
