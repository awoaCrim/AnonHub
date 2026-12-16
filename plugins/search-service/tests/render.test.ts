import { afterEach, describe, expect, it, vi } from "vitest";

import { createTavilyBackend } from "../src/backends/tavily.js";
import { createPageRenderer, isRenderableUrl, isThinContent } from "../src/render.js";
import { jsonResponse, stubFetch } from "./helpers.js";

const clock = { now: () => 0 } as never;
const long = "正文".repeat(200);

afterEach(() => vi.unstubAllGlobals());

function setup(handler: (url: string) => Response) {
  const fetch = stubFetch((url) => handler(url));
  const renderer = createPageRenderer({ endpoint: "https://render.example.com/" });
  const tool = createTavilyBackend({ apiKey: "k" }, { blacklist: [], renderer }, clock).createScrapeTool!();
  const calls = (host: string) => fetch.mock.calls.filter((call) => new URL(String(call[0])).hostname === host).length;
  return { tool, calls };
}

describe("read_webpage render fallback", () => {
  it("keeps the extract result when it has enough text", async () => {
    const { tool, calls } = setup(() => jsonResponse({ results: [{ url: "https://example.com/a", raw_content: long }] }));
    const output = await tool.execute({ urls: ["https://example.com/a"] }, {} as never);
    expect(output.results).toEqual([{ url: "https://example.com/a", content: long }]);
    expect(calls("render.example.com")).toBe(0);
  });

  it("renders a page whose extract is near empty", async () => {
    const { tool, calls } = setup((url) =>
      url.startsWith("https://render.example.com/") ? new Response(long) : jsonResponse({ results: [{ url: "https://example.com/a", raw_content: " ok " }] }),
    );
    const output = await tool.execute({ urls: ["https://example.com/a"] }, {} as never);
    expect(output.results).toEqual([{ url: "https://example.com/a", content: long }]);
    expect(calls("render.example.com")).toBe(1);
  });

  it("renders a failed extract, and reports failure when the render gives nothing", async () => {
    const { tool } = setup((url) =>
      url.startsWith("https://render.example.com/")
        ? new Response("", { status: 502 })
        : jsonResponse({ results: [], failed_results: [{ url: "https://example.com/a", error: "x" }] }),
    );
    const output = await tool.execute({ urls: ["https://example.com/a"] }, {} as never);
    expect(output.results).toEqual([{ url: "https://example.com/a", error: "这个网页没能提取出内容。" }]);
  });

  it("renders the pages the bot asks to render without extracting them", async () => {
    const { tool, calls } = setup((url) => (url.startsWith("https://render.example.com/") ? new Response(long) : jsonResponse({ results: [] })));
    const output = await tool.execute({ urls: ["https://docs.qq.com/doc/DXXXX"], render: true }, {} as never);
    expect(output.results).toEqual([{ url: "https://docs.qq.com/doc/DXXXX", content: long }]);
    expect(calls("api.tavily.com")).toBe(0);
  });

  it("does nothing extra without a renderer", async () => {
    const fetch = stubFetch(() => jsonResponse({ results: [{ url: "https://example.com/a", raw_content: "" }] }));
    const tool = createTavilyBackend({ apiKey: "k" }, { blacklist: [] }, clock).createScrapeTool!();
    await tool.execute({ urls: ["https://example.com/a"] }, {} as never);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(Object.keys((tool.inputSchema as { shape: object }).shape)).not.toContain("render");
  });
});

describe("render helpers", () => {
  it("judges thin content by non-whitespace characters", () => {
    expect(isThinContent(undefined)).toBe(true);
    expect(isThinContent("  a \n b ")).toBe(true);
    expect(isThinContent(long)).toBe(false);
  });

  it("refuses private and local targets before a URL leaves", () => {
    for (const url of [
      "http://127.0.0.1/",
      "http://10.0.0.5/a",
      "http://[::1]/",
      "http://localhost/",
      "http://intranet/",
      "http://nas.local/",
      "http://u:p@example.com/",
      "file:///etc/passwd",
    ])
      expect(isRenderableUrl(url)).toBe(false);
    expect(isRenderableUrl("https://docs.qq.com/doc/x")).toBe(true);
    expect(isRenderableUrl("https://8.8.8.8/")).toBe(true);
  });
});
