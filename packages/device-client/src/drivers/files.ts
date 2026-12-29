import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { MAX_FILE_TRANSFER_BYTES, type DeviceInvocation, type OperationResult } from "@yesimbot/contracts";
import { AppError, isInside, resolveInside, writeFileAtomic } from "@yesimbot/foundation";
import { z } from "zod/v4";

import type { DeviceDriver } from "../driver.js";

const pathSchema = z
  .string()
  .max(4096)
  .refine(
    (value) =>
      value === "" ||
      value.split("/").every(
        (part) =>
          !!part &&
          part !== "." &&
          part !== ".." &&
          // Control characters are refused on purpose: Windows forbids them in names.
          // oxlint-disable-next-line no-control-regex
          !/[\\:\u0000-\u001f<>"|?*]/.test(part) &&
          !/[. ]$/.test(part) &&
          !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      ),
  );
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const anyPath = z
  .string()
  .max(4096)
  .refine((value) => !value.includes("\0"));
const inputSchemas: Record<FileMethod, z.ZodTypeAny> = {
  read: z
    .object({
      path: anyPath,
      offset: z.number().int().min(0).max(MAX_FILE_TRANSFER_BYTES).optional(),
      length: z.number().int().min(0).max(MAX_FILE_BYTES).optional(),
    })
    .strict()
    .refine((input) => input.length === undefined || input.offset !== undefined),
  list: z.object({ path: anyPath }).strict(),
  mkdir: z.object({ path: anyPath }).strict(),
  write: z
    .object({
      path: anyPath,
      data: z.string().max(12 * 1024 * 1024),
      expectedSha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .nullable()
        .optional(),
      append: z.literal(true).optional(),
    })
    .strict(),
};

type FileMethod = "read" | "write" | "list" | "mkdir";

type FileInput = { path: string; data?: string; expectedSha256?: string | null; append?: true; offset?: number; length?: number };

/**
 * A relative path is inside the computer's workspace, one directory every conversation shares (the command line starts
 * there too). An absolute path must lie inside one of the project directories the device's owner opened locally
 * (`projectRoots`), following links only as far as they stay inside it.
 *
 * `write` may carry `expectedSha256`: the file is replaced only while its content still has that hash, and `null`
 * means it must not exist yet. An existing file keeps its permissions. `append` adds the data to the end of an existing
 * file instead (an upload sent in parts), up to {@link MAX_FILE_TRANSFER_BYTES} in all. `read` with `offset` answers one
 * part of a file of up to that size, with the file's whole `size` (a download in parts).
 */
export class LocalFilesDriver implements DeviceDriver {
  readonly capability = "workspace.files" as const;
  private readonly projectRoots: readonly string[];

  readonly methods: DeviceDriver["methods"] = Object.fromEntries(
    (["read", "write", "list", "mkdir"] as const).map((method) => [
      method,
      { execute: (invocation: DeviceInvocation, signal: AbortSignal) => this.execute(method, invocation, signal) },
    ]),
  );

  constructor(
    private readonly root: string,
    projectRoots: readonly string[] = [],
  ) {
    this.projectRoots = projectRoots.map((directory) => resolve(directory));
  }

  private async execute(method: FileMethod, invocation: DeviceInvocation, signal: AbortSignal): Promise<OperationResult> {
    const parsed = inputSchemas[method].safeParse(invocation.input);
    if (!parsed.success || signal.aborted) return { status: "rejected", code: "invalid_file_input" };
    const input = parsed.data as FileInput;
    try {
      if (!isAbsolute(input.path)) return await this.workspace(method, input, signal);
      // The command line and these tools report absolute paths: one inside the workspace is taken as its relative form.
      const target = resolve(input.path);
      for (const root of new Set([resolve(this.root), await resolveInside(this.root, "", { links: "within" }).catch(() => resolve(this.root))]))
        if (isInside(root, target)) return await this.workspace(method, { ...input, path: relative(root, target).split(sep).join("/") }, signal);
      return await this.project(method, input, signal);
    } catch (error) {
      // A missing file or parent is a known outcome: nothing was read or written.
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error instanceof AppError && error.code === "path_missing"))
        return { status: "failed", code: method === "read" || method === "list" ? "file_not_found" : "parent_not_found" };
      throw error;
    }
  }

  private async workspace(method: FileMethod, input: FileInput, signal: AbortSignal): Promise<OperationResult> {
    if (isAbsolute(input.path) || !pathSchema.safeParse(input.path).success) return { status: "rejected", code: "invalid_file_input" };
    const root = resolve(this.root);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if ((await lstat(root)).isSymbolicLink()) return { status: "rejected", code: "unsafe_workspace_root" };
    const target = await insideWorkspace(root, input.path, method === "write" || method === "mkdir");
    if (method === "list") return listDirectory(target, false);
    if (method === "read") return withPath(await readTarget(target, input, signal), target);
    if (!input.path) return { status: "rejected", code: "workspace_root_immutable" };
    if (method === "mkdir") {
      await mkdir(target, { mode: 0o700 });
      return { status: "succeeded", output: {} };
    }
    if (!input.append) await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    return withPath(await writeTarget(target, input, 0o600, signal), target);
  }

  private async project(method: FileMethod, input: FileInput, signal: AbortSignal): Promise<OperationResult> {
    const located = await this.locate(input.path, method === "write" || method === "mkdir");
    if (typeof located === "string") return { status: "rejected", code: located };
    if (method === "list") return listDirectory(located.target, true);
    if (method === "read") return readTarget(located.target, input, signal);
    if (located.target === located.root) return { status: "rejected", code: "workspace_root_immutable" };
    if (method === "mkdir") {
      await mkdir(located.target, { recursive: true });
      return { status: "succeeded", output: {} };
    }
    await mkdir(dirname(located.target), { recursive: true });
    return writeTarget(located.target, input, 0o644, signal);
  }

  /**
   * The real path of an absolute path inside a project root. Links are followed and must end inside the same root;
   * a path that does not exist yet is placed under the real path of its nearest existing ancestor.
   */
  private async locate(path: string, allowMissing: boolean): Promise<{ target: string; root: string } | string> {
    const target = resolve(path);
    const root = this.projectRoots.find((candidate) => isInside(candidate, target));
    if (!root) return "path_outside_roots";
    let realRoot: string;
    try {
      realRoot = await resolveInside(root, "", { links: "within" });
    } catch {
      return "project_root_unavailable";
    }
    try {
      return { target: await resolveInside(root, target, { links: "within", allowMissing }), root: realRoot };
    } catch (error) {
      if (error instanceof AppError && error.code === "path_outside_root") return "path_outside_roots";
      throw error;
    }
  }
}

/** A workspace file's place on this computer, so the bot can find it from the command line. */
function withPath(result: OperationResult, path: string): OperationResult {
  return result.status === "succeeded" ? { ...result, output: { ...(result.output as object), path } } : result;
}

/**
 * The real path of a workspace-relative path. No component may be a link and the file may have no other name;
 * with `allowMissingLeaf` the path may not exist yet.
 */
async function insideWorkspace(root: string, path: string, allowMissingLeaf: boolean): Promise<string> {
  if ((await lstat(root)).isSymbolicLink()) throw new Error("unsafe_workspace_root");
  try {
    return await resolveInside(root, path ? join(...path.split("/")) : "", { links: "reject", allowMissing: allowMissingLeaf, rejectHardlinks: true });
  } catch (error) {
    if (error instanceof AppError && (error.code === "path_is_link" || error.code === "path_hardlinked"))
      throw new Error("workspace_link_denied", { cause: error });
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") throw new Error("workspace_parent_not_directory", { cause: error });
    throw error;
  }
}

async function listDirectory(target: string, showLinks: boolean): Promise<OperationResult> {
  const entries = await readdir(target, { withFileTypes: true });
  if (entries.length > 10_000) return { status: "failed", code: "directory_too_large" };
  return {
    status: "succeeded",
    output: entries
      .filter((item) => showLinks || !item.isSymbolicLink())
      .map((item) => ({ name: item.name, directory: item.isDirectory(), ...(item.isSymbolicLink() ? { link: true } : {}) })),
  };
}

async function readTarget(target: string, input: FileInput, signal: AbortSignal): Promise<OperationResult> {
  if (input.offset !== undefined) return readPart(target, input.offset, input.length ?? MAX_FILE_BYTES, signal);
  const metadata = await stat(target);
  if (!metadata.isFile()) return { status: "failed", code: "file_unavailable" };
  if (metadata.size > MAX_FILE_BYTES) return { status: "failed", code: "file_too_large" };
  const bytes = await readFile(target, { signal });
  if (bytes.length > MAX_FILE_BYTES) return { status: "failed", code: "file_too_large" };
  return { status: "succeeded", output: { data: bytes.toString("base64"), bytes: bytes.length } };
}

/** `length` bytes from `offset` (fewer at the end), and the size of the whole file. */
async function readPart(target: string, offset: number, length: number, signal: AbortSignal): Promise<OperationResult> {
  const handle = await open(target, constants.O_RDONLY);
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) return { status: "failed", code: "file_unavailable" };
    if (metadata.size > MAX_FILE_TRANSFER_BYTES) return { status: "failed", code: "file_too_large" };
    if (offset > metadata.size) return { status: "rejected", code: "invalid_file_input" };
    const buffer = Buffer.alloc(Math.min(length, metadata.size - offset));
    let filled = 0;
    while (filled < buffer.length && !signal.aborted) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, offset + filled);
      if (!bytesRead) break;
      filled += bytesRead;
    }
    if (signal.aborted) return { status: "rejected", code: "invalid_file_input" };
    const bytes = buffer.subarray(0, filled);
    return { status: "succeeded", output: { data: bytes.toString("base64"), bytes: filled, size: metadata.size } };
  } finally {
    await handle.close();
  }
}

/** Atomic replace through a temporary sibling, after the optional content check; an existing file keeps its mode. */
async function writeTarget(target: string, input: FileInput, newMode: number, signal: AbortSignal): Promise<OperationResult> {
  if (typeof input.data !== "string") return { status: "rejected", code: "invalid_file_data" };
  const bytes = Buffer.from(input.data, "base64");
  if (bytes.toString("base64") !== input.data) return { status: "rejected", code: "invalid_file_data" };
  if (bytes.length > MAX_FILE_BYTES) return { status: "rejected", code: "file_too_large" };
  if (input.append) return input.expectedSha256 === undefined ? appendTarget(target, bytes, signal) : { status: "rejected", code: "invalid_file_input" };
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing && !existing.isFile()) return { status: "rejected", code: "not_a_file" };
  // Replacing one name of a hard-linked file would split it from its other names.
  if (existing && existing.nlink > 1) return { status: "rejected", code: "file_hardlinked" };
  if (input.expectedSha256 === null && existing) return { status: "rejected", code: "file_exists" };
  if (typeof input.expectedSha256 === "string" && !existing) return { status: "rejected", code: "file_changed" };
  const expect = input.expectedSha256 === null ? "absent" : input.expectedSha256 === undefined ? undefined : { sha256: input.expectedSha256 };
  try {
    await writeFileAtomic(target, bytes, { mode: existing ? existing.mode & 0o7777 : newMode, signal, ...(expect ? { expect } : {}) });
  } catch (error) {
    if (error instanceof AppError && error.code === "file_changed") return { status: "rejected", code: expect === "absent" ? "file_exists" : "file_changed" };
    throw error;
  }
  return { status: "succeeded", output: { bytes: bytes.length } };
}

/** Grows the one name of an existing regular file; a link in its place is not followed. */
async function appendTarget(target: string, bytes: Buffer, signal: AbortSignal): Promise<OperationResult> {
  let handle;
  try {
    handle = await open(target, constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "failed", code: "file_not_found" };
    if (code === "ELOOP" || code === "EISDIR") return { status: "rejected", code: "not_a_file" };
    throw error;
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) return { status: "rejected", code: "not_a_file" };
    if (metadata.nlink > 1) return { status: "rejected", code: "file_hardlinked" };
    if (metadata.size + bytes.length > MAX_FILE_TRANSFER_BYTES) return { status: "rejected", code: "file_too_large" };
    if (signal.aborted) return { status: "rejected", code: "invalid_file_input" };
    await handle.appendFile(bytes);
  } finally {
    await handle.close();
  }
  return { status: "succeeded", output: { bytes: bytes.length } };
}
