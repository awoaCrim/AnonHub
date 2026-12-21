import { asSchema } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createRenderTool, RenderFileError, workspaceRelativePath, type WorkspaceFileReader } from "../src/workspace/render.js";

const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXYsAAAAASUVORK5CYII=", "base64"));
const uri = "artifact://render/render.png";

function fixture(reader?: WorkspaceFileReader) {
  const put = vi.fn(async () => uri);
  const forTool = vi.fn(() => ({ put }));
  const resources = {
    maxBytes: 5 * 1024 * 1024,
    artifacts: { forTool },
    detectImageMediaType: vi.fn((bytes: Uint8Array) => (Buffer.from(bytes).equals(Buffer.from(PNG)) ? "image/png" : undefined)),
  };
  const request = vi.fn(async () => new Response(PNG, { headers: { "Content-Type": "image/png" } }));
  vi.stubGlobal("fetch", request);
  const tool = createRenderTool("http://renderer.internal/render", resources as never, reader);
  return { tool, resources, put, forTool, request };
}

const execution = { turnId: "turn", toolCallId: "call", messages: [] } as never;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("render", () => {
  // Preview records, 2026-11-20: told to write long HTML into a file first, a scheduled group turn (no admin, so no file
  // tools) delegated the page to a background task, which could not write it either.
  it("takes the content directly, Markdown first, and asks the bot to render it itself", () => {
    const { description } = fixture().tool;
    expect(description).toContain("写成 markdown");
    expect(description).toContain("不要委派后台任务");
    expect(description).not.toContain("path");
  });

  it("sends Markdown as Markdown and leaves its default width to the renderer", async () => {
    const f = fixture();
    const markdown = "# 周报\n\n| 项目 | 状态 |\n| --- | --- |\n| 渲染 | 完成 |";
    expect(await f.tool.execute({ markdown }, execution)).toMatchObject({ ok: true, uri });
    expect(f.request).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ body: JSON.stringify({ markdown }) }));
  });

  it("stores a PNG in the current channel and returns a send_message image element", async () => {
    const f = fixture();
    const html = '<!doctype html><meta charset="utf-8"><h1>AI 每日早报</h1>';
    const result = await f.tool.execute({ html }, execution);
    expect(f.request).toHaveBeenCalledWith(
      new URL("http://renderer.internal/render"),
      expect.objectContaining({
        method: "POST",
        redirect: "manual",
        body: JSON.stringify({ html }),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(f.forTool).toHaveBeenCalledWith("render");
    expect(f.put).toHaveBeenCalledWith(Buffer.from(PNG), { mediaType: "image/png", filename: "render.png" });
    expect(result).toEqual({
      ok: true,
      uri,
      mediaType: "image/png",
      byteLength: PNG.byteLength,
      width: 1,
      height: 1,
      sendMessageMarkup: `<img src="${uri}"/>`,
    });
  });

  it.each(["", " ", "中".repeat(70_000)])("rejects empty or oversized HTML before requesting the renderer", async (html) => {
    const f = fixture();
    expect(await f.tool.execute({ html }, execution)).toEqual({ ok: false, error: "invalid_html" });
    expect(f.request).not.toHaveBeenCalled();
  });

  // Production, 2026-12: the one failed render in a month asked for 460 pixels.
  it.each([
    [460, 480],
    [1441, 1440],
    [700.5, 701],
  ])("renders a width outside the range at its nearest end (%s)", async (width, sent) => {
    const f = fixture();
    expect(await f.tool.execute({ html: "<h1>test</h1>", width }, execution)).toMatchObject({ ok: true });
    expect(f.request).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ body: JSON.stringify({ html: "<h1>test</h1>", width: sent }) }));
  });

  it("rejects unsafe configured renderer URLs", () => {
    const f = fixture();
    for (const url of ["file:///etc/passwd", "http://user:password@example.com/render"]) {
      expect(() => createRenderTool(url, f.resources as never)).toThrow("workspace_renderer_url_invalid");
    }
  });

  it("reports renderer HTTP errors without claiming an image exists", async () => {
    const f = fixture();
    f.request.mockResolvedValue(new Response("unavailable", { status: 503 }));
    expect(await f.tool.execute({ html: "<h1>test</h1>" }, execution)).toEqual({ ok: false, error: "renderer_http_503" });
    expect(f.put).not.toHaveBeenCalled();
  });

  it.each(["text/html", "image/jpeg"])("rejects a non-PNG response (%s)", async (mediaType) => {
    const f = fixture();
    f.request.mockResolvedValue(new Response(PNG, { headers: { "Content-Type": mediaType } }));
    expect(await f.tool.execute({ html: "<h1>test</h1>" }, execution)).toEqual({ ok: false, error: "invalid_renderer_image" });
    expect(f.put).not.toHaveBeenCalled();
  });

  it("rejects invalid PNG data even when the content type claims PNG", async () => {
    const f = fixture();
    f.request.mockResolvedValue(new Response("not an image", { headers: { "Content-Type": "image/png" } }));
    expect(await f.tool.execute({ html: "<h1>test</h1>" }, execution)).toEqual({ ok: false, error: "invalid_renderer_image" });
    expect(f.put).not.toHaveBeenCalled();
  });

  it("bounds the response stream before persisting an image", async () => {
    const f = fixture();
    f.resources.maxBytes = PNG.byteLength - 1;
    expect(await f.tool.execute({ html: "<h1>test</h1>" }, execution)).toEqual({ ok: false, error: "renderer_image_too_large" });
    expect(f.put).not.toHaveBeenCalled();
  });

  it("does not request the renderer after the turn was aborted", async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort();
    expect(await f.tool.execute({ html: "<h1>test</h1>" }, { abortSignal: controller.signal } as never)).toEqual({ ok: false, error: "aborted" });
    expect(f.request).not.toHaveBeenCalled();
  });

  it("reports artifact persistence failures instead of inventing an image URI", async () => {
    const f = fixture();
    f.put.mockRejectedValue(new Error("disk error"));
    expect(await f.tool.execute({ html: "<h1>test</h1>" }, execution)).toEqual({ ok: false, error: "render_failed" });
  });

  it("renders a workspace file given by path, sending its content as html", async () => {
    const html = '<!doctype html><meta charset="utf-8"><h1>日报</h1>';
    const reader = vi.fn(async () => new TextEncoder().encode(html));
    const f = fixture(reader);
    const result = await f.tool.execute({ path: "./reports/daily.html", width: 1200 }, execution);
    expect(reader).toHaveBeenCalledWith({ path: "reports/daily.html" }, { signal: expect.any(AbortSignal), maxBytes: 200_000 });
    expect(f.request).toHaveBeenCalledWith(
      new URL("http://renderer.internal/render"),
      expect.objectContaining({ body: JSON.stringify({ html, width: 1200 }) }),
    );
    expect(result).toMatchObject({ ok: true, uri });
  });

  it.each([{}, { html: "<h1>x</h1>", path: "report.html" }, { html: "<h1>x</h1>", markdown: "# x" }])(
    "requires exactly one of markdown, html and path: %j",
    async (input) => {
      const f = fixture(vi.fn());
      expect(await f.tool.execute(input as never, execution)).toMatchObject({ ok: false, error: "content_required" });
      expect(f.request).not.toHaveBeenCalled();
    },
  );

  it("offers path only where a workspace can be read", async () => {
    const without = fixture();
    expect(Object.keys(((await asSchema(without.tool.inputSchema).jsonSchema) as { properties: object }).properties)).toEqual(["markdown", "html", "width"]);
    expect(await without.tool.execute({ path: "report.html" }, execution)).toMatchObject({ ok: false, error: "path_unavailable" });
    const withReader = fixture(vi.fn());
    expect(Object.keys(((await asSchema(withReader.tool.inputSchema).jsonSchema) as { properties: object }).properties)).toEqual([
      "markdown",
      "html",
      "path",
      "width",
    ]);
  });

  it.each(["../secret.html", "/etc/passwd", "reports/../../x.html", "a//b.html", "/home/workspace", "dir\\x.html", "a\0.html", ""])(
    "refuses a path outside the workspace before reading (%j)",
    async (path) => {
      const reader = vi.fn();
      const f = fixture(reader);
      expect(await f.tool.execute({ path }, execution)).toMatchObject({ ok: false, error: "invalid_path" });
      expect(reader).not.toHaveBeenCalled();
      expect(f.request).not.toHaveBeenCalled();
    },
  );

  it("accepts the forms the file tools use for the same file", () => {
    for (const path of ["report.html", "./report.html", "/home/workspace/report.html", "workspace:///report.html"])
      expect(workspaceRelativePath(path)).toEqual({ path: "report.html" });
    expect(workspaceRelativePath("日报/今天.html")).toEqual({ path: "日报/今天.html" });
    // A file on a named computer.
    expect(workspaceRelativePath("workspace://22222222-2222-4222-8222-222222222222/a/b.html")).toEqual({
      device: "22222222-2222-4222-8222-222222222222",
      path: "a/b.html",
    });
  });

  it.each(["file_not_found", "file_too_large", "invalid_path", "file_unavailable"] as const)(
    "reports a workspace read failure (%s) without rendering",
    async (code) => {
      const f = fixture(vi.fn(async () => Promise.reject(new RenderFileError(code))));
      expect(await f.tool.execute({ path: "report.html" }, execution)).toEqual({ ok: false, error: code });
      expect(f.request).not.toHaveBeenCalled();
    },
  );

  it("renders a .md file as Markdown", async () => {
    const reader = vi.fn(async () => new TextEncoder().encode("# 日报"));
    const f = fixture(reader);
    expect(await f.tool.execute({ path: "daily.md" }, execution)).toMatchObject({ ok: true });
    expect(reader).toHaveBeenCalledWith({ path: "daily.md" }, expect.objectContaining({ maxBytes: 100_000 }));
    expect(f.request).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ body: JSON.stringify({ markdown: "# 日报" }) }));
  });

  it("rejects a file that is not UTF-8 text or is empty", async () => {
    const binary = fixture(vi.fn(async () => Uint8Array.from([0xff, 0xfe, 0x00])));
    expect(await binary.tool.execute({ path: "a.html" }, execution)).toMatchObject({ ok: false, error: "invalid_file" });
    const empty = fixture(vi.fn(async () => new Uint8Array()));
    expect(await empty.tool.execute({ path: "a.html" }, execution)).toMatchObject({ ok: false, error: "invalid_html" });
    expect(binary.request).not.toHaveBeenCalled();
    expect(empty.request).not.toHaveBeenCalled();
  });
});
