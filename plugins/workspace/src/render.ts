import type { AgentMessage, AgentTool } from "@yesimbot/agent-runtime";
import { AppError, httpFetch } from "@yesimbot/foundation";
import type { ChannelResources } from "koishi-plugin-yesimbot/kernel";
import { z } from "zod/v4";

import { WORKSPACE_ERRORS } from "./errors.js";
import { DEFAULT_WORKSPACE_MOUNT } from "./mounts.js";

export const RENDER_TIMEOUT_MS = 30_000;

const MAX_HTML_BYTES = 200_000;
const MAX_MARKDOWN_BYTES = 100_000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PATH_LENGTH = 4096;

const MARKDOWN = z.string().min(1).max(MAX_MARKDOWN_BYTES).describe("Markdown 正文，支持表格、代码块和 $公式$").optional();
const HTML = z.string().min(1).max(MAX_HTML_BYTES).describe("完整 HTML 文档，含 UTF-8 声明和内联样式").optional();
// Outside the range counts as its nearest end: a model asking for 460 got a refusal instead of a picture.
const WIDTH = z.int().describe("宽度，480 到 1440 像素，Markdown 默认 800、HTML 默认 1000；高度随内容，最多 8000").optional();

/** With a workspace file reader the document may come from a file. */
const RENDER_FROM_FILE_SCHEMA = z.strictObject({
  markdown: MARKDOWN,
  html: HTML,
  path: z.string().min(1).max(MAX_PATH_LENGTH).describe("工作区里的文件，和文件工具一样的相对路径；.md 按 Markdown，其他按 HTML").optional(),
  width: WIDTH,
});

const RENDER_SCHEMA = z.strictObject({ markdown: MARKDOWN, html: HTML, width: WIDTH });

/**
 * Reads one file of the conversation workspace (the one the file tools use), given a path relative to its root.
 * It refuses a path or link that leaves the workspace (`invalid_path`) and a file above `maxBytes`.
 */
export type WorkspaceFileReader = (
  relativePath: string,
  options: { signal: AbortSignal; maxBytes: number; messages: readonly AgentMessage[] },
) => Promise<Uint8Array>;

export type RenderOutput =
  | { ok: true; uri: string; mediaType: "image/png"; byteLength: number; width: number; height: number; sendMessageMarkup: string }
  | { ok: false; error: string; message?: string };

export type RenderResources = Pick<ChannelResources, "artifacts" | "maxBytes" | "detectImageMediaType">;

type RenderInput = z.infer<typeof RENDER_FROM_FILE_SCHEMA>;

/** Why a workspace file could not be read; the tool reports the code. */
export class RenderFileError extends Error {
  constructor(readonly code: "invalid_path" | "file_not_found" | "file_too_large" | "file_unavailable") {
    super(code);
  }
}

/**
 * A workspace file path as the file tools write it: relative (`report.html`, `./reports/a.html`), under the
 * workspace mount (`/home/workspace/report.html`) or as a `workspace:///` reference. Anything else, including
 * `..` segments and other absolute paths, is not in the workspace.
 */
export function workspaceRelativePath(path: string): string | undefined {
  if (!path || path.length > MAX_PATH_LENGTH || path.includes("\0") || path.includes("\\")) return undefined;
  let relative = path;
  if (relative.startsWith("workspace:///")) relative = relative.slice("workspace:///".length);
  else if (relative.startsWith(`${DEFAULT_WORKSPACE_MOUNT}/`)) relative = relative.slice(DEFAULT_WORKSPACE_MOUNT.length + 1);
  else if (relative.startsWith("/")) return undefined;
  const segments = relative.split("/").filter((segment, index) => !(segment === "." && index === 0));
  if (!segments.length || segments.some((segment) => !segment || segment === "." || segment === "..")) return undefined;
  return segments.join("/");
}

export function createRenderTool(url: string, resources: RenderResources, readWorkspaceFile?: WorkspaceFileReader): AgentTool<RenderInput, RenderOutput> {
  const endpoint = new URL(url);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new AppError(WORKSPACE_ERRORS.workspace_renderer_url_invalid, { effect: "none" });
  }
  return {
    name: "render",
    description:
      "把内容渲染成 PNG 图片。正文、列表、表格、代码和公式写成 markdown，排版样式由系统提供；只有要自己设计版式的海报、卡片才写完整 HTML（内联 CSS，不执行脚本、不加载外部资源）。" +
      (readWorkspaceFile ? "内容已在工作区文件里就传 path，不必再读出来。" : "") +
      "渲染一两次就能完成，自己直接做，不要委派后台任务。返回的 height 超出预期说明内容溢出或换行了。要发出图片，把返回的 sendMessageMarkup 原文作为 send_message 的一个 text 单元发送。",
    inputSchema: (readWorkspaceFile ? RENDER_FROM_FILE_SCHEMA : RENDER_SCHEMA) as z.ZodType<RenderInput>,
    execute: async (input, execution) => {
      const given = [input?.markdown, input?.html, input?.path].filter((value) => value !== undefined).length;
      if (given !== 1) return { ok: false, error: "content_required", message: "markdown、html 和 path 必须且只能提供一个。" };
      const width = input.width === undefined ? undefined : Math.min(1440, Math.max(480, Math.round(input.width)));
      const signal = AbortSignal.any([AbortSignal.timeout(RENDER_TIMEOUT_MS), ...(execution.abortSignal ? [execution.abortSignal] : [])]);
      let document: { markdown: string } | { html: string };
      if (input.markdown !== undefined) document = { markdown: input.markdown };
      else if (input.html !== undefined) document = { html: input.html };
      else {
        if (!readWorkspaceFile) return { ok: false, error: "path_unavailable", message: "当前会话没有可读的工作区，请改用 markdown 或 html。" };
        const relative = typeof input.path === "string" ? workspaceRelativePath(input.path) : undefined;
        if (!relative) return { ok: false, error: "invalid_path", message: "path 只能是当前会话工作区内的相对路径。" };
        const markdown = /\.(md|markdown)$/i.test(relative);
        const maxBytes = markdown ? MAX_MARKDOWN_BYTES : MAX_HTML_BYTES;
        try {
          const bytes = await readWorkspaceFile(relative, { signal, maxBytes, messages: execution.messages ?? [] });
          if (bytes.byteLength > maxBytes) return { ok: false, error: "file_too_large" };
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
          document = markdown ? { markdown: text } : { html: text };
        } catch (error) {
          if (error instanceof RenderFileError) return { ok: false, error: error.code };
          if (error instanceof TypeError) return { ok: false, error: "invalid_file", message: "文件不是 UTF-8 文本。" };
          return { ok: false, error: execution.abortSignal?.aborted ? "aborted" : signal.aborted ? "renderer_timeout" : "file_unavailable" };
        }
      }
      const text = "markdown" in document ? document.markdown : document.html;
      if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text) > ("markdown" in document ? MAX_MARKDOWN_BYTES : MAX_HTML_BYTES))
        return { ok: false, error: "markdown" in document ? "invalid_markdown" : "invalid_html" };
      return requestPng(endpoint, { ...document, ...(width === undefined ? {} : { width }) }, resources, "render", signal, execution.abortSignal);
    },
  };
}

/** The renderer's answer to `body` (a page, its width and pictures), kept as the tool's PNG artifact. */
export async function requestPng(
  endpoint: URL,
  body: Record<string, unknown>,
  resources: RenderResources,
  tool: string,
  signal: AbortSignal,
  callSignal?: AbortSignal,
): Promise<RenderOutput> {
  try {
    signal.throwIfAborted();
    // The renderer is the operator's own service (a sidecar or a public one): no address restriction, no redirects.
    const response = await httpFetch(endpoint, {
      purpose: "public",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      timeoutMs: RENDER_TIMEOUT_MS,
      maxBytes: MAX_IMAGE_BYTES,
      maxRedirects: 0,
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, error: `renderer_http_${response.status}` };
    }
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "image/png" || !response.body) {
      await response.body?.cancel();
      return { ok: false, error: "invalid_renderer_image" };
    }
    const maxBytes = Math.min(resources.maxBytes, MAX_IMAGE_BYTES);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let byteLength = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        byteLength += value.byteLength;
        if (byteLength > maxBytes) {
          await reader.cancel();
          return { ok: false, error: "renderer_image_too_large" };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = Buffer.concat(chunks, byteLength);
    if (resources.detectImageMediaType(bytes) !== "image/png") return { ok: false, error: "invalid_renderer_image" };
    signal.throwIfAborted();
    const uri = await resources.artifacts.forTool(tool).put(bytes, { mediaType: "image/png", filename: `${tool}.png` });
    return {
      ok: true,
      uri,
      mediaType: "image/png",
      byteLength,
      width: bytes.readUInt32BE(16),
      height: bytes.readUInt32BE(20),
      sendMessageMarkup: `<img src="${uri}"/>`,
    };
  } catch (cause) {
    // The shared client's own limits: a declared or streamed body past the size limit, and its timeout.
    if (cause instanceof AppError && cause.code === "network_response_too_large") return { ok: false, error: "renderer_image_too_large" };
    if (cause instanceof AppError && cause.code === "network_timeout") return { ok: false, error: "renderer_timeout" };
    return { ok: false, error: callSignal?.aborted ? "aborted" : signal.aborted ? "renderer_timeout" : "render_failed" };
  }
}
