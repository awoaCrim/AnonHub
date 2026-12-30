import type { AgentTool, AgentToolExecuteContext } from "@yesimbot/agent-runtime";
import { MAX_FILE_TRANSFER_BYTES, SANDBOX_DEVICE_ID, type DeviceView, type OperationResult } from "@yesimbot/contracts";
import { AppError, contentHash, decodeBase64, newId, systemClock, type Clock } from "@yesimbot/foundation";
import { z } from "zod/v4";

import type { ChannelContext } from "../channels/index.js";
import type { Devices } from "../devices.js";
import { RESOURCE_MAX_BYTES, resourceErrorCode, type ChannelResources } from "../resources/index.js";
import { toolOperationId } from "./computer-call.js";
import { applyExactEdit, EDIT_FILE_SCHEMA, editDiff, hasLineNumberPrefix, type ExactEditRefusal } from "./exact-edit.js";
import { workspaceUri } from "./workspace-uri.js";

/** Lines one `read_file` returns by default, and the characters it returns at most. */
const READ_LINES = 2000;
const READ_CHARS = 20_000;
const LINE_CHARS = 2000;
/** How long a looked-up device (features, project directories) is reused. */
const DEVICE_CACHE_MS = 30_000;

/** Left out, the listing is the working directory: models call `list_files {}` for it (production, 2026-12). */
const LIST_PATH = z.strictObject({ path: z.string().max(4096).optional().describe("留空是工作目录") });

const READ_FILE_SCHEMA = z.strictObject({
  path: z.string().max(4096),
  offset: z.int().min(1).describe("从第几行开始读（从 1 开始）").optional(),
  limit: z.int().min(1).max(READ_LINES).describe("最多读几行").optional(),
});

const WRITE_FILE_SCHEMA = z.strictObject({
  path: z.string().max(4096),
  content: z
    .string()
    .max(128 * 1024)
    .optional(),
  source: z.string().max(4096).optional().describe("asset:// 或 artifact:// 资源，原样复制成这个文件；和 content 二选一"),
});

/** One device write: a client takes a file of more than this in parts (`append`). */
const WRITE_PART_BYTES = 8 * 1024 * 1024;

const PATH_DESCRIPTION =
  "path：工作目录里的路径（相对路径从工作目录算起，不跟随命令行 cd 到的目录；工作目录内的绝对路径也可以），或电脑主人在客户端设置里开放的项目目录下的绝对路径（其他位置不能用文件工具访问，只能用命令行）。";

const SYSTEMS: Record<DeviceView["platform"], string> = { win32: "Windows", darwin: "macOS", linux: "Linux" };

/** Until when, and how to stop a device read. */
type DeviceReadOptions = { signal: AbortSignal; clock?: Clock };

/**
 * What the bot last saw of each device file in one runtime. Editing or overwriting a file needs a read first, and is
 * refused when the file changed since (a person, a formatter, a command): the bot works from what it has seen. Also
 * caches what each computer supports, so a call does not look the device up every time.
 */
export class DeviceFileState {
  private readonly seen = new Map<string, string>();
  private readonly views = new Map<string, { at: number; view?: DeviceView }>();

  constructor(
    private readonly devices: Pick<Devices, "list">,
    public readonly clock: Clock = systemClock(),
  ) {}

  remember(deviceId: string, path: string, content: Uint8Array): void {
    this.seen.set(key(deviceId, path), sha256(content));
  }

  /** Hash of the content last read or written, if the bot has seen this file. */
  seenHash(deviceId: string, path: string): string | undefined {
    return this.seen.get(key(deviceId, path));
  }

  async view(deviceId: string): Promise<DeviceView | undefined> {
    const cached = this.views.get(deviceId);
    if (cached && this.clock.now() - cached.at < DEVICE_CACHE_MS) return cached.view;
    let view: DeviceView | undefined;
    try {
      view = (await this.devices.list()).find((item) => item.deviceId === deviceId && !item.revokedAt);
    } catch {
      // Unknown support: only what every client accepts is sent.
    }
    this.views.set(deviceId, { at: this.clock.now(), view });
    return view;
  }

  async projectFiles(deviceId: string): Promise<boolean> {
    return (await this.view(deviceId))?.features?.includes("project-files") ?? false;
  }
}

/**
 * Device file tools: relative paths stay in the conversation's own directory, absolute ones only in the project
 * directories the computer's owner opened. `device` is read at call time: the bot may switch computers.
 */
export function createDeviceFileTools(
  devices: Devices,
  scope: ChannelContext,
  device: () => string,
  state: DeviceFileState = new DeviceFileState(devices),
  resources?: Pick<ChannelResources, "openStrict">,
): AgentTool[] {
  const call = (execution: AgentToolExecuteContext, deviceId: string, method: string, input: Record<string, unknown>, segment = method) =>
    devices.invoke(
      deviceId,
      {
        scope,
        operationId: toolOperationId(execution, `files/${segment}`),
        capability: "workspace.files",
        method,
        input,
        expiresAt: state.clock.now() + 30_000,
      },
      execution.abortSignal,
    );
  const readFile: AgentTool<{ path: string; offset?: number; limit?: number }> = {
    name: "read_file",
    description:
      `read_file：读取电脑上的文件。${PATH_DESCRIPTION}` +
      "文字文件按行返回，每行前面是行号和制表符（只用于显示，不属于文件内容）；默认从第 1 行读，一次最多约 2000 行或 2 万字，没读完时返回 next，用 offset（起始行号）和 limit（行数）继续读。修改或覆盖已有文件前必须先读。",
    inputSchema: READ_FILE_SCHEMA,
    execute: async (input, execution) => {
      const deviceId = device();
      const path = await toolPath(state, deviceId, input.path);
      if (typeof path !== "string") return path;
      input = { ...input, path };
      const result = await call(execution, deviceId, "read", { path: input.path });
      if (result.status !== "succeeded") return explain(result, state, deviceId);
      const bytes = decodeFile(result.output);
      const uri = isAbsolutePath(input.path) ? {} : { uri: workspaceUri(deviceId, input.path) };
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return {
          status: "succeeded",
          bytes: bytes.length,
          ...uri,
          message: isAbsolutePath(input.path) ? "二进制文件，不能按文字读取。" : "二进制文件，使用 read 读取该 URI。",
        };
      }
      state.remember(deviceId, input.path, bytes);
      return { status: "succeeded", ...uri, ...placeOnComputer(result.output), ...numberedLines(text, input.offset, input.limit) };
    },
  };
  const writeFile: AgentTool<{ path: string; content?: string; source?: string }> = {
    name: "write_file",
    description:
      `write_file：新建文件，或把整个文件换成 content（UTF-8 文字）。${PATH_DESCRIPTION}` +
      "覆盖已有文件前必须先 read_file 读过；读完后文件又被改动会被拒绝，需要重新读取。局部修改用 edit_file。缺少的上级目录会自动创建。" +
      (resources
        ? "聊天里收到的文件（[文件：名字 asset://…]，如 Word、PDF、压缩包）或工具产出的 artifact://，用 source 原样复制到电脑上，再用命令行处理。"
        : ""),
    inputSchema: WRITE_FILE_SCHEMA,
    execute: async (input, execution) => {
      if ((input.content === undefined) === (input.source === undefined))
        return { status: "rejected", code: "invalid_file_input", message: "content 和 source 填其中一个。" };
      if (input.source !== undefined && !resources) return { status: "rejected", code: "invalid_file_input", message: "这里不能复制资源，只能写 content。" };
      const deviceId = device();
      const path = await toolPath(state, deviceId, input.path);
      if (typeof path !== "string") return path;
      input = { ...input, path };
      let bytes: Buffer;
      if (input.source === undefined) bytes = Buffer.from(input.content!, "utf8");
      else {
        try {
          const opened = await resources!.openStrict(input.source, execution.abortSignal, undefined, RESOURCE_MAX_BYTES);
          bytes = Buffer.from(opened.bytes);
        } catch (cause) {
          const code = resourceErrorCode(cause);
          if (!code) throw cause;
          return {
            status: "rejected",
            code,
            message: code === "resource_too_large" ? "资源太大，没有写入。" : "读不到 source 这个资源，没有写入：URI 要原样用消息或工具给的。",
          };
        }
      }
      // The client replaces the file only if it is still what the bot read (or, unread, does not exist yet).
      const check = (await state.projectFiles(deviceId)) ? { expectedSha256: state.seenHash(deviceId, input.path) ?? null } : {};
      // A copied file can be larger than one write takes; the rest follows in parts.
      for (let offset = 0; offset === 0 || offset < bytes.length; offset += WRITE_PART_BYTES) {
        const data = bytes.subarray(offset, offset + WRITE_PART_BYTES).toString("base64");
        const result = await call(
          execution,
          deviceId,
          "write",
          { path: input.path, data, ...(offset ? { append: true } : check) },
          offset ? `write-${offset}` : "write",
        );
        if (result.status !== "succeeded") {
          if (!offset) return explain(result, state, deviceId);
          // The parts before it are on the computer, in place of what was there: known, so that writing it again is let through.
          state.remember(deviceId, input.path, bytes.subarray(0, offset));
          return {
            ...result,
            written: offset,
            bytes: bytes.length,
            message: `文件没有写完：前 ${offset} 字节已经写入，这个文件现在不完整，不能使用。用同样的参数重新写一次，会从头覆盖它。`,
          };
        }
        if (offset + WRITE_PART_BYTES >= bytes.length) {
          state.remember(deviceId, input.path, bytes);
          return {
            status: "succeeded",
            ...(isAbsolutePath(input.path) ? {} : { uri: workspaceUri(deviceId, input.path) }),
            ...placeOnComputer(result.output),
            bytes: bytes.length,
            ...(input.content === undefined ? {} : { lines: lineCount(input.content) }),
          };
        }
      }
      throw new Error("unreachable");
    },
  };
  const listFiles: AgentTool<{ path?: string }> = {
    name: "list_files",
    description: `list_files：列出目录里的文件和子目录。path 留空是工作目录；也可以是工作目录里的相对路径，或项目目录下的绝对路径。`,
    inputSchema: LIST_PATH,
    execute: async (input, execution) => {
      const deviceId = device();
      const path = await toolPath(state, deviceId, input.path ?? "");
      if (typeof path !== "string") return path;
      const result = await call(execution, deviceId, "list", { path });
      return result.status === "succeeded" ? result : explain(result, state, deviceId);
    },
  };
  return ([readFile, writeFile, listFiles] as AgentTool[]).map(withDevicePath);
}

/**
 * edit_file: an exact text replacement of a file the bot has read and that has not changed since.
 * The client replaces it only if it still has the content just edited, and the result shows the change as a diff.
 */
export function createDeviceEditTool(
  devices: Devices,
  scope: ChannelContext,
  device: () => string,
  state: DeviceFileState = new DeviceFileState(devices),
): AgentTool {
  return withDevicePath({
    name: "edit_file",
    description:
      `edit_file：精确替换电脑上一个文字文件里的一段内容，用于局部修改，不必整篇重写。${PATH_DESCRIPTION}` +
      "改之前必须先用 read_file 读过这个文件；读完后文件又被改动（包括命令行或别人修改）会被拒绝，需要重新读取。" +
      "oldString 必须和文件内容逐字一致（包括空白和缩进），不要带 read_file 显示的行号前缀；出现多次时用更长的片段或 replaceAll。成功后返回改动的 diff。新建文件或整篇重写用 write_file。",
    inputSchema: EDIT_FILE_SCHEMA,
    execute: async (input, execution) => {
      // Refuse before touching the device; the schema is not necessarily validated at runtime.
      if (!input.oldString || input.oldString === input.newString)
        return {
          status: "rejected",
          code: input.oldString ? "no_change" : "empty_old_string",
          message: deviceRefusalMessage(input.oldString ? "no_change" : "empty_old_string"),
        };
      const deviceId = device();
      const path = await toolPath(state, deviceId, input.path);
      if (typeof path !== "string") return path;
      input = { ...input, path };
      const call = (method: "read" | "write", body: Record<string, unknown>) =>
        devices.invoke(
          deviceId,
          {
            scope,
            operationId: toolOperationId(execution, `files/edit-${method}`),
            capability: "workspace.files",
            method,
            input: body,
            expiresAt: state.clock.now() + 30_000,
          },
          execution.abortSignal,
        );
      const read = await call("read", { path: input.path });
      if (read.status !== "succeeded") return explain(read, state, deviceId);
      const bytes = decodeFile(read.output);
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return { status: "rejected", code: "not_text", message: "不是 UTF-8 文字文件，不能用 edit_file 修改。" };
      }
      const seen = state.seenHash(deviceId, input.path);
      if (!seen) return { status: "rejected", code: "read_before_edit", message: "改之前先用 read_file 读这个文件，看过当前内容再改。" };
      const current = sha256(bytes);
      if (seen !== current)
        return {
          status: "rejected",
          code: "file_changed_since_read",
          message: "这个文件在你上次读取之后被改过（可能是用户、其他程序或命令行），先重新 read_file 看最新内容，再决定怎么改。",
        };
      const edit = applyExactEdit(text, input.oldString, input.newString, input.replaceAll);
      if (!edit.ok)
        return {
          status: "rejected",
          code: edit.code,
          message:
            deviceRefusalMessage(edit.code, edit.occurrences) +
            (edit.code === "not_found" && hasLineNumberPrefix(input.oldString) ? "oldString 里像是带了行号前缀，去掉它再试。" : ""),
        };
      const updated = Buffer.from(edit.text, "utf8");
      const check = (await state.projectFiles(deviceId)) ? { expectedSha256: current } : {};
      const written = await call("write", { path: input.path, data: updated.toString("base64"), ...check });
      if (written.status !== "succeeded") return explain(written, state, deviceId);
      state.remember(deviceId, input.path, updated);
      return {
        status: "succeeded",
        replacements: edit.replacements,
        ...(isAbsolutePath(input.path) ? {} : { uri: workspaceUri(deviceId, input.path) }),
        ...placeOnComputer(written.output),
        diff: editDiff(input.path, text, edit.text, edit.spans),
      };
    },
  } as AgentTool);
}

/**
 * Which computer the bot works on and its workspace there, the one directory every conversation shares on it, for the
 * system prompt. A client that does not announce its workspace gets the name only.
 */
export async function computerPlacePrompt(state: DeviceFileState, deviceId: string | undefined): Promise<string> {
  const view = deviceId ? await state.view(deviceId) : undefined;
  if (!view) return "文件位于已绑定电脑的工作目录。";
  if (view.deviceId === SANDBOX_DEVICE_ID)
    return `当前用的是云端沙箱（Linux），本会话的目录是 ${view.workspaceRoot}：文件工具的相对路径和命令行的默认目录都是它，只属于当前会话；${view.projectRoots?.[0]} 是本实例所有会话共用的目录，用绝对路径读写。`;
  const computer = `当前电脑是「${view.name}」（${SYSTEMS[view.platform]}）`;
  if (!view.workspaceRoot) return `${computer}，文件在它的工作目录里；命令行的默认目录以命令返回的 cwd 为准。`;
  const variable = view.platform === "win32" ? "$env:WORKSPACE" : "$WORKSPACE";
  return `${computer}，工作目录是 ${view.workspaceRoot}：文件工具的相对路径、命令行的默认目录和 ${variable} 都是它，各个会话共用。`;
}

/** The project directories of the computer in use, for the system prompt; empty when it has none. */
export async function projectFilesPrompt(state: DeviceFileState, deviceId: string | undefined): Promise<string> {
  if (!deviceId) return "";
  const view = await state.view(deviceId);
  if (!view?.features?.includes("project-files") || !view.projectRoots?.length || view.deviceId === SANDBOX_DEVICE_ID) return "";
  return `这台电脑的主人开放了这些项目目录，文件工具可以用绝对路径直接读写其中的文件：${view.projectRoots.join("、")}。改代码和配置优先用 read_file/edit_file（会检查读后是否被改动并返回 diff），不要用命令行拼 sed 或 heredoc 改文件。`;
}

export async function readDeviceFile(
  devices: Pick<Devices, "invoke">,
  scope: ChannelContext,
  deviceId: string,
  path: string,
  options: DeviceReadOptions & { maxBytes: number },
): Promise<Uint8Array> {
  const bytes = decodeFile(await readOnDevice(devices, scope, deviceId, { path }, options));
  if (bytes.length > options.maxBytes) throw new AppError("workspace_device_file_too_large", { effect: "none" });
  return bytes;
}

/**
 * The size of a device file without its bytes, from the client that reads in parts (up to {@link MAX_FILE_TRANSFER_BYTES}).
 */
export async function deviceFileSize(
  devices: Pick<Devices, "invoke">,
  scope: ChannelContext,
  deviceId: string,
  path: string,
  options: DeviceReadOptions,
): Promise<number> {
  const size = ((await readOnDevice(devices, scope, deviceId, { path, offset: 0, length: 0 }, options)) as { size?: unknown } | undefined)?.size;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_TRANSFER_BYTES)
    throw new AppError("workspace_device_file_invalid", { effect: "none" });
  return size;
}

/** POSIX, drive-letter and UNC paths; everything else is relative to the conversation's directory. */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

/** `path` relative to the workspace `root` when it lies inside it; Windows paths compare without case, either separator. */
export function workspaceRelative(path: string, root: string): string | undefined {
  const windows = /^[A-Za-z]:[\\/]/.test(root) || root.startsWith("\\\\");
  const slashes = (value: string) => (windows ? value.replace(/\\/g, "/") : value).replace(/\/+$/, "");
  const [whole, base] = [slashes(path), slashes(root)];
  const same = (a: string, b: string) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (same(whole, base)) return "";
  if (!same(whole.slice(0, base.length + 1), `${base}/`)) return undefined;
  const rest = whole.slice(base.length + 1);
  return rest.split("/").some((part) => part === "..") ? undefined : rest;
}

/**
 * The path as the computer's file tools take it, or why it is refused. One inside the computer's workspace is made
 * relative to it, however written (production, 2026-12-20: a bot wrote the workspace's own absolute path on Windows and
 * was told the computer opened no project directory). Any other absolute path is refused before reaching a client that
 * cannot take one, or a computer with no project directory.
 */
async function toolPath(state: DeviceFileState, deviceId: string, path: string): Promise<string | (OperationResult & { message: string })> {
  if (typeof path !== "string" || !isAbsolutePath(path)) return path;
  const view = await state.view(deviceId);
  const inside = view?.workspaceRoot ? workspaceRelative(path, view.workspaceRoot) : undefined;
  if (inside !== undefined) return inside;
  if (!view?.features?.includes("project-files"))
    return {
      status: "rejected",
      code: "client_update_required",
      message: "这台电脑的客户端还不支持项目目录，文件工具只能用工作目录里的相对路径；更新电脑客户端后才能用绝对路径。",
    };
  if (!view.projectRoots?.length)
    return {
      status: "rejected",
      code: "path_outside_roots",
      message: "这台电脑没有开放项目目录，文件工具只能用工作目录里的相对路径。项目目录由电脑主人在客户端设置里添加，bot 不能自己添加。",
    };
  return path;
}

/** Says what a refused or failed file call means; the client's own code stays. */
async function explain(result: OperationResult, state: DeviceFileState, deviceId: string): Promise<unknown> {
  if (result.status === "succeeded" || result.status === "unknown") return result;
  const message = await fileMessage(result.code, state, deviceId);
  return message ? { ...result, message } : result;
}

async function fileMessage(code: string, state: DeviceFileState, deviceId: string): Promise<string | undefined> {
  switch (code) {
    case "path_outside_roots": {
      const roots = (await state.view(deviceId))?.projectRoots ?? [];
      return `这个路径不在电脑开放的项目目录里${roots.length ? `（开放的目录：${roots.join("、")}）` : ""}。项目目录由电脑主人在客户端设置里添加，bot 不能自己添加；其他位置只能用命令行或工作目录。`;
    }
    case "project_root_unavailable":
      return "这个项目目录在电脑上不存在或无法访问，请让电脑主人检查客户端设置。";
    case "file_exists":
      return "文件已经存在：先用 read_file 读它，再用 edit_file 修改或用 write_file 覆盖。";
    case "file_changed":
      return "文件在你上次读取之后被改过，没有写入。先重新 read_file 看最新内容，再决定怎么改。";
    case "file_hardlinked":
      return "这个文件有多个硬链接，整篇替换会把它和其他链接分开，没有写入。需要时用命令行处理。";
    case "not_a_file":
      return "这个路径是目录或特殊文件，不能当文件写入。";
    case "invalid_file_input":
      return "path 不合法，没有执行。工作目录里的文件用相对路径：不以 / 开头，不含 ..、反斜杠、冒号或 Windows 保留名，空字符串表示工作目录本身；项目目录里的文件用完整的绝对路径。";
    case "file_not_found":
      return "文件或目录不存在，检查路径（可以先 list_files 看看）。";
    case "parent_not_found":
      return "上级目录不存在。";
    case "file_unavailable":
      return "不是普通文件，或文件超过 8 MB。";
    default:
      return undefined;
  }
}

/**
 * `.`, a leading `./`, doubled and trailing slashes mean what they say, but the client refuses them (preview records,
 * 2026-11-19: `list_files {path: "."}` failed in three tasks). Absolute paths are left to the client's checks.
 */
function withDevicePath(tool: AgentTool): AgentTool {
  return { ...tool, execute: (input, execution) => tool.execute({ ...input, path: devicePath(input?.path) }, execution) };
}

function devicePath(path: unknown): unknown {
  if (typeof path !== "string" || isAbsolutePath(path)) return path;
  let normalized = path.replace(/\/{2,}/g, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  normalized = normalized.replace(/\/+$/, "");
  return normalized === "." ? "" : normalized;
}

function numberedLines(text: string, offset = 1, limit = READ_LINES) {
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  const total = text ? lines.length : 0;
  const from = Math.min(Math.max(1, Math.floor(offset)), Math.max(1, total));
  const rows: string[] = [];
  let chars = 0,
    to = from - 1;
  for (let index = from - 1; index < total && rows.length < Math.max(1, Math.floor(limit)); index++) {
    let line = lines[index]!.endsWith("\r") ? lines[index]!.slice(0, -1) : lines[index]!;
    if (line.length > LINE_CHARS) line = `${line.slice(0, LINE_CHARS)}…（此行过长，已截断）`;
    const row = `${String(index + 1).padStart(6)}\t${line}`;
    if (rows.length && chars + row.length + 1 > READ_CHARS) break;
    rows.push(row);
    chars += row.length + 1;
    to = index + 1;
  }
  return {
    totalLines: total,
    from,
    to,
    ...(to < total ? { next: to + 1 } : {}),
    ...(text.includes("\r\n") ? { lineEndings: "crlf" } : {}),
    text: rows.join("\n"),
  };
}

function lineCount(text: string): number {
  if (!text) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

function deviceRefusalMessage(code: ExactEditRefusal, occurrences = 0): string {
  switch (code) {
    case "empty_old_string":
      return "oldString 不能为空；新建文件或整篇重写用 write_file。";
    case "no_change":
      return "oldString 和 newString 相同，不需要修改。";
    case "not_found":
      return "文件里没有找到 oldString，确认它和文件内容逐字一致（包括空白和缩进）。";
    case "ambiguous":
      return `oldString 在文件里出现 ${occurrences} 次；换更长、唯一的片段，或设 replaceAll: true。`;
  }
}

function key(deviceId: string, path: string): string {
  const normalized = isAbsolutePath(path)
    ? path
        .replace(/\\/g, "/")
        .replace(/\/{2,}/g, "/")
        .replace(/(.)\/$/, "$1")
        .replace(/^([a-z]):/, (_, drive: string) => `${drive.toUpperCase()}:`)
    : path.replace(/^(\.\/)+/, "").replace(/\/{2,}/g, "/");
  return `${deviceId}\0${normalized}`;
}

function sha256(bytes: Uint8Array): string {
  return contentHash(bytes);
}

/** One `workspace.files read`; a failure keeps the device's reason where it matters to the caller. */
async function readOnDevice(
  devices: Pick<Devices, "invoke">,
  scope: ChannelContext,
  deviceId: string,
  input: { path: string; offset?: number; length?: number },
  options: DeviceReadOptions,
): Promise<unknown> {
  const result = await devices.invoke(
    deviceId,
    {
      scope,
      operationId: newId(),
      capability: "workspace.files",
      method: "read",
      input,
      expiresAt: (options.clock ?? systemClock()).now() + 30_000,
    },
    options.signal,
  );
  if (result.status === "succeeded") return result.output;
  const code =
    result.code === "file_too_large"
      ? "workspace_device_file_too_large"
      : result.code === "file_not_found"
        ? "workspace_device_file_not_found"
        : "workspace_device_file_unavailable";
  throw new AppError(code, { effect: "none", detail: result.code });
}

/** Where a conversation file is on the computer (newer clients report it): the path to use in commands. */
function placeOnComputer(output: unknown): { path?: string } {
  const path = (output as { path?: unknown } | undefined)?.path;
  return typeof path === "string" ? { path } : {};
}

function decodeFile(output: unknown): Buffer {
  const data = (output as { data?: unknown } | undefined)?.data;
  const bytes = typeof data === "string" && data.length <= 12 * 1024 * 1024 ? decodeBase64(data) : undefined;
  if (!bytes) throw new AppError("workspace_device_file_invalid", { effect: "none" });
  return bytes;
}
