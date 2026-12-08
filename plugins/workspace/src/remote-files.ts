import { createHash, randomBytes } from "node:crypto";

import type { AgentTool } from "@yesimbot/agent-runtime";
import type { Clock } from "@yesimbot/foundation";
import { toolActors, type ChannelContext, type Devices } from "koishi-plugin-yesimbot/kernel";
import { z } from "zod/v4";

import { toolOperationId } from "./computer-call.js";

/** A file read from a host is shown up to this size. */
const READ_MAX_BYTES = 2 * 1024 * 1024;

/** What one ssh command reads: its base64 still fits the computer shell's untruncated output. */
const READ_CHUNK_BYTES = 256 * 1024;

/** The largest file one write carries. */
const WRITE_MAX_BYTES = 2 * 1024 * 1024;

/** What one ssh command writes: its base64 has to fit a single command line of the computer's shell. */
const WRITE_CHUNK_BYTES = 45 * 1024;

/** An ssh destination: a `~/.ssh/config` alias, or `user@host`. */
const HOST = /^(?:[A-Za-z0-9._-]{1,64}@)?[A-Za-z0-9._-]{1,253}$/;

/** Remote exit codes of the scripts below, each a reason. */
const EXIT: Record<number, { code: string; message: string }> = {
  90: { code: "remote_path_invalid", message: "路径在远端解析失败。" },
  91: { code: "remote_file_not_found", message: "远端没有这个文件。" },
  92: { code: "remote_not_a_file", message: "这个路径在远端不是普通文件。" },
  93: { code: "remote_directory_missing", message: "远端没有这个文件所在的目录；需要时先用 computer_exec 建好目录。" },
  94: { code: "remote_file_changed", message: "远端文件在上次读取之后被改过，没有写入。先 read 看现在的内容再改。" },
  95: { code: "remote_write_failed", message: "写入远端文件失败（权限不够或磁盘问题），文件没有改动。" },
  96: { code: "remote_read_before_write", message: "远端已经有这个文件，覆盖前先 read 它。" },
};

const SSH_FAILED = 255;

type RemoteInput = {
  host: string;
  port?: number;
  action: "read" | "write" | "edit";
  path: string;
  offset?: number;
  limit?: number;
  content?: string;
  oldString?: string;
  newString?: string;
  replaceAll?: boolean;
};

/**
 * `remote_file`: reads, writes and edits a file on a host the bound computer reaches by ssh. Paths and contents go as
 * base64, so no quoting is involved; `BatchMode` keeps ssh from waiting at a password prompt. A write keeps the file's
 * owner and mode (it is rewritten in place), and replaces an existing file only as last read here, by its hash.
 */
export function createRemoteFileTool(devices: Devices, scope: ChannelContext, device: () => string, clock: Clock): AgentTool<RemoteInput> {
  /** The hash each file had when this conversation last read or wrote it, by host and path. */
  const known = new Map<string, string>();
  const key = (input: RemoteInput) => `${input.host}:${input.port ?? 22}:${input.path}`;

  /** Device calls of one tool call, each its own operation. */
  const calls = new WeakMap<object, number>();
  const run = async (input: RemoteInput, script: string, execution: Parameters<NonNullable<AgentTool["execute"]>>[1]) => {
    const call = (calls.get(execution) ?? 0) + 1;
    calls.set(execution, call);
    const command = `ssh -o BatchMode=yes -o ConnectTimeout=15 ${input.port ? `-p ${input.port} ` : ""}-- ${input.host} '${script}'`;
    return devices.invoke(
      device(),
      {
        scope,
        actors: toolActors(execution.messages, scope.platform),
        operationId: toolOperationId(execution, `remote-file-${call}`),
        capability: "computer.shell",
        method: "exec",
        input: { command, timeoutMs: 60_000 },
        expiresAt: clock.now() + 75_000,
      },
      execution.abortSignal,
    );
  };

  /** A failed run as the bot reads it, or the output of one that went through. */
  const outcome = (result: Awaited<ReturnType<typeof run>>) => {
    if (result.status !== "succeeded") return { failure: result };
    const output = result.output as { exitCode?: number | null; stdout?: string; stderr?: string; timedOut?: boolean };
    if (output.timedOut) return { failure: { status: "unknown", code: "remote_timeout", message: "远端命令超时，结果未知：先 read 确认文件现在的样子。" } };
    if (output.exitCode === 0) return { stdout: output.stdout ?? "" };
    if (output.exitCode === SSH_FAILED)
      return {
        failure: {
          status: "failed",
          code: "remote_connection_failed",
          message: `连不上这台主机或认证失败（不会停下来等密码）：${(output.stderr ?? "").trim().slice(-300)}`,
        },
      };
    const reason = EXIT[output.exitCode ?? -1];
    return { failure: { status: "failed", ...(reason ?? { code: "remote_command_failed", message: (output.stderr ?? "").trim().slice(-300) }) } };
  };

  const read = async (input: RemoteInput, execution: Parameters<NonNullable<AgentTool["execute"]>>[1]) => {
    let size = 0;
    let sha256 = "";
    const chunks: Buffer[] = [];
    for (let at = 0; at === 0 || (at < size && at < READ_MAX_BYTES); at += READ_CHUNK_BYTES) {
      const result = outcome(await run(input, readScript(input.path, at), execution));
      if (result.failure) return result.failure;
      const [sizeLine = "", hashLine = "", marker, ...data] = result.stdout.split("\n");
      const chunkSize = Number(sizeLine.replace(/^SIZE /, ""));
      const chunkHash = hashLine.replace(/^HASH /, "").trim();
      if (marker !== "DATA" || !Number.isSafeInteger(chunkSize))
        return { status: "failed", code: "remote_output_invalid", message: "远端返回的内容格式不对。" };
      if (at > 0 && (chunkSize !== size || chunkHash !== sha256))
        return { status: "failed", code: "remote_file_changed", message: "远端文件在读取过程中被改了，再读一次。" };
      size = chunkSize;
      sha256 = chunkHash;
      chunks.push(Buffer.from(data.join(""), "base64"));
    }
    const bytes = Buffer.concat(chunks);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { status: "failed", code: "remote_file_binary", message: "这是二进制文件，不能按文本读写。" };
    }
    const truncated = size > bytes.byteLength;
    if (!truncated) known.set(key(input), sha256);
    const lines = text.split("\n");
    const from = input.offset ?? 0;
    const shown = lines.slice(from, input.limit ? from + input.limit : undefined);
    return {
      host: input.host,
      path: input.path,
      size,
      sha256,
      text: shown.join("\n"),
      ...(from > 0 || shown.length < lines.length ? { lines: `${from}–${from + shown.length}/${lines.length}` } : {}),
      ...(truncated ? { truncated: true, note: `只读了前 ${READ_MAX_BYTES} 字节，这个文件不能用 remote_file 改。` } : {}),
    };
  };

  const write = async (input: RemoteInput, content: string, execution: Parameters<NonNullable<AgentTool["execute"]>>[1], expected?: string) => {
    const bytes = Buffer.from(content, "utf8");
    if (bytes.byteLength > WRITE_MAX_BYTES)
      return {
        status: "rejected",
        code: "remote_content_too_large",
        message: `一次最多写 ${WRITE_MAX_BYTES} 字节；更大的文件先写到电脑上，再用 scp 或 rsync 传过去。`,
      };
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const temporary = randomBytes(8).toString("hex");
    const guard = expected ?? known.get(key(input));
    const parts = Math.max(1, Math.ceil(bytes.byteLength / WRITE_CHUNK_BYTES));
    for (let part = 0; part < parts; part++) {
      const chunk = bytes.subarray(part * WRITE_CHUNK_BYTES, (part + 1) * WRITE_CHUNK_BYTES);
      const result = outcome(
        await run(input, writeScript(input.path, chunk, { temporary, first: part === 0, last: part === parts - 1, guard, sha256 }), execution),
      );
      if (result.failure) {
        // A part that did not go through may leave the temporary file behind.
        if (part > 0) await run(input, `${remotePath(input.path)}rm -f -- "$p.yesimbot-${temporary}"`, execution).catch(() => undefined);
        return result.failure;
      }
    }
    known.set(key(input), sha256);
    return { host: input.host, path: input.path, written: true, size: bytes.byteLength, sha256 };
  };

  return {
    name: "remote_file",
    description:
      "读、写、改电脑能用 ssh 连上的远端主机上的文本文件（host 写 ~/.ssh/config 里的别名或 user@host），代替 ssh 加 cat、sed、heredoc 的写法：路径和内容原样传过去，不用处理引号。" +
      "read 返回文本和 sha256，offset、limit 按行截取；write 写入整个文件（新文件，或先 read 过的文件）；edit 把 oldString 换成 newString（必须唯一，或 replaceAll），基于最新读到的内容，远端在此期间被改过会拒绝。" +
      `写入保留原文件的属主和权限。一次最多读 ${READ_MAX_BYTES / 1024} KB、写 ${WRITE_MAX_BYTES / 1024} KB。连不上或要密码时直接失败，不会卡住。`,
    inputSchema: z.strictObject({
      host: z.string().regex(HOST).describe("ssh 目标：别名或 user@host"),
      port: z.number().int().min(1).max(65535).optional(),
      action: z.enum(["read", "write", "edit"]),
      path: z
        .string()
        .min(1)
        .max(4096)
        .refine((path) => !path.includes("\0") && (path.startsWith("/") || path.startsWith("~/")), "路径写绝对路径或 ~/ 开头")
        .describe("远端文件的绝对路径，或 ~/ 开头"),
      offset: z.number().int().min(0).optional().describe("read：从第几行开始（0 起）"),
      limit: z.number().int().min(1).optional().describe("read：最多几行"),
      content: z.string().optional().describe("write：文件的全部内容"),
      oldString: z.string().min(1).optional().describe("edit：要替换的原文"),
      newString: z.string().optional().describe("edit：换成的内容"),
      replaceAll: z.boolean().optional().describe("edit：替换所有出现的地方"),
    }),
    execute: async (input, execution) => {
      if (input.action === "read") return read(input, execution);
      if (input.action === "write") {
        if (input.content === undefined) return { status: "rejected", code: "invalid_remote_input", message: "write 需要 content。" };
        return write(input, input.content, execution);
      }
      if (input.oldString === undefined || input.newString === undefined)
        return { status: "rejected", code: "invalid_remote_input", message: "edit 需要 oldString 和 newString。" };
      const current = (await read({ ...input, offset: undefined, limit: undefined }, execution)) as { text?: string; sha256?: string; truncated?: boolean };
      if (current.text === undefined || !current.sha256) return current;
      if (current.truncated) return { status: "rejected", code: "remote_file_too_large", message: "文件太大，不能用 remote_file 改。" };
      const count = current.text.split(input.oldString).length - 1;
      if (count === 0) return { status: "rejected", code: "remote_edit_not_found", message: "文件里没有 oldString 这段原文，没有改动。先 read 看现在的内容。" };
      if (count > 1 && !input.replaceAll)
        return { status: "rejected", code: "remote_edit_ambiguous", message: `oldString 出现了 ${count} 次：多带几行上下文让它唯一，或者设 replaceAll。` };
      const next = input.replaceAll ? current.text.split(input.oldString).join(input.newString) : current.text.replace(input.oldString, () => input.newString!);
      const written = await write(input, next, execution, current.sha256);
      return "written" in written ? { ...written, replacements: input.replaceAll ? count : 1 } : written;
    },
  };
}

/** The path, decoded on the remote side; `~/` is the remote user's home. */
function remotePath(path: string): string {
  const encoded = Buffer.from(path.startsWith("~/") ? path.slice(2) : path, "utf8").toString("base64");
  return `p=$(printf %s ${encoded} | base64 -d) || exit 90; ${path.startsWith("~/") ? 'p="$HOME/$p"; ' : ""}`;
}

/** sha256 of the file in shell variable `name`, by whichever tool the host has. */
const hashOf = (name: string) => `$( (sha256sum 2>/dev/null || shasum -a 256) < "$${name}" | cut -d" " -f1)`;

/** Size, hash and base64 of one chunk of the file, from byte `at`. */
function readScript(path: string, at: number): string {
  return (
    `${remotePath(path)}[ -e "$p" ] || exit 91; [ -f "$p" ] || exit 92; echo "SIZE $(wc -c < "$p" | tr -d " ")"; echo "HASH ${hashOf("p")}"; echo DATA; ` +
    `tail -c +${at + 1} "$p" | head -c ${READ_CHUNK_BYTES} | base64`
  );
}

/**
 * One part of a write: the parts go to a temporary file next to the target, and the last one rewrites the target in
 * place (owner and mode stay) once the whole content is there as sent, an existing file only when its hash is `guard`.
 */
function writeScript(
  path: string,
  bytes: Buffer,
  part: { readonly temporary: string; readonly first: boolean; readonly last: boolean; readonly guard?: string; readonly sha256: string },
): string {
  const drop = (code: number) => `{ rm -f -- "$t"; exit ${code}; }`;
  const guard = (fail: (code: number) => string) =>
    part.guard ? `[ -f "$p" ] || ${fail(91)}; [ "${hashOf("p")}" = "${part.guard}" ] || ${fail(94)}; ` : `[ -e "$p" ] && ${fail(96)}; `;
  return (
    `${remotePath(path)}t="$p.yesimbot-${part.temporary}"; ` +
    (part.first ? `[ -d "$(dirname -- "$p")" ] || exit 93; ${guard((code) => `exit ${code}`)}` : `[ -f "$t" ] || exit 95; `) +
    `printf %s ${bytes.toString("base64")} | base64 -d ${part.first ? ">" : ">>"} "$t" || ${drop(95)}; ` +
    (part.last
      ? `${part.first ? "" : guard(drop)}[ "${hashOf("t")}" = "${part.sha256}" ] || ${drop(95)}; cat -- "$t" > "$p" || ${drop(95)}; rm -f -- "$t"`
      : "")
  );
}
