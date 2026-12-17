import { manualClock } from "@yesimbot/foundation";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createSearXNGBackend } from "../src/backends/searxng.js";
import { createTavilyBackend } from "../src/backends/tavily.js";
import { cleanPageText } from "../src/utils.js";
import { jsonResponse, stubFetch } from "./helpers.js";

const clock = manualClock(Date.UTC(2026, 11, 17));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("search results the model reads", () => {
  const results = [
    { title: "https://www.douyin.com/shipin/758", url: "https://www.douyin.com/shipin/758", content: "a ​​  b\n\n c", score: 0.7 },
    { title: "Video", url: "https://www.bilibili.com/video/BV1?spm_id_from=333.788&p=2", content: "x", score: 0.5 },
    { title: "Video again", url: "https://www.bilibili.com/video/BV1?p=2&utm_source=app", content: "y", score: 0.4 },
  ];
  const expected = [
    { url: "https://www.douyin.com/shipin/758", snippet: "a b c" },
    { title: "Video", url: "https://www.bilibili.com/video/BV1?p=2", snippet: "x" },
  ];

  it("drops score, the query echo, a title equal to the URL and tracking parameters, and merges links that differ only by tracking", async () => {
    stubFetch(() => jsonResponse({ results }));
    const output = await createTavilyBackend({ apiKey: "k" }, { blacklist: [] }, clock)
      .createSearchTool()
      .execute({ query: "q" }, {} as never);
    expect(output).toEqual({ provider: "tavily", results: expected });
  });

  it("gives SearXNG results the same shape and keeps its engine note", async () => {
    stubFetch(() => jsonResponse({ results: results.map((result) => ({ ...result, engine: "google" })) }));
    const output = await createSearXNGBackend({ endpoint: "https://s.example" }, { blacklist: [] })
      .createSearchTool()
      .execute({ query: "q" }, {} as never);
    expect(output).toEqual({ provider: "searxng", results: expected.map((result) => ({ ...result, metadata: { engine: "google" } })) });
  });
});

describe("page text", () => {
  it("cleans a Tavily extract of its clear noise and keeps the rest", async () => {
    const raw = [
      "[Skip to content](#start-of-content)   ",
      " \t ",
      "",
      "",
      "## Navigation Menu",
      "[Sign in](/login?return_to=https%3A%2F%2Fgithub.com)",
      "",
      "[Sign in](/login?return_to=https%3A%2F%2Fgithub.com)",
      "![](https://img.example/a.png)",
      "![logo](https://img.example/b.png) see [docs](https://d.example/x?utm_source=a&id=2) and [home](//cdn.example/y)",
      "```",
      "}",
      "}",
      "",
      "",
      "x",
      "```",
    ].join("\n");
    stubFetch(() => jsonResponse({ results: [{ url: "https://github.com/a", raw_content: raw }] }));
    const output = await createTavilyBackend({ apiKey: "k" }, { blacklist: [] }, clock).createScrapeTool!().execute(
      { urls: ["https://github.com/a"] },
      {} as never,
    );
    expect(output.results[0]!.content).toBe(
      [
        "Skip to content",
        "",
        "## Navigation Menu",
        "Sign in",
        "",
        "![logo](https://img.example/b.png) see [docs](https://d.example/x?id=2) and [home](//cdn.example/y)",
        "```",
        "}",
        "}",
        "",
        "x",
        "```",
      ].join("\n"),
    );
  });

  it("leaves plain text alone", () => {
    expect(cleanPageText("one\n\ntwo")).toBe("one\n\ntwo");
  });
});
