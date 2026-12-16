import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { markdownDocument } from "../markdown.mjs";
import { launchBrowser, LIMITS, preparePage, render, validateInput } from "../renderer.mjs";
import { createServer } from "../server.mjs";

let browser;
before(async () => {
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close();
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXYsAAAAASUVORK5CYII=", "base64");

test("renders Chinese HTML into a bounded PNG without depending on a desktop", async () => {
  const bytes = await render(browser, {
    html: "<style>body{font-family:sans-serif;background:#fcf6eb}h1{color:#123456}</style><h1>昨日 AI 资讯早报</h1><p>用于静态渲染验收的合成内容</p>",
    width: 800,
  });
  assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(bytes.readUInt32BE(16), 800);
  assert.ok(bytes.readUInt32BE(20) > 0 && bytes.readUInt32BE(20) <= LIMITS.maxHeight);
  assert.ok(bytes.byteLength > 1000 && bytes.byteLength < LIMITS.imageBytes);
  // Each render closes its isolated context.
  assert.equal(browser.contexts().length, 0);
});

test("captures the complete long document beyond the initial viewport at the requested width", async () => {
  const html =
    "<style>body{margin:0}article{height:1700px;background:linear-gradient(#fff,#ddd)}footer{height:80px;background:#f00}aside{width:5000px;height:10px}</style><article>长文顶部</article><footer>底部完整标记</footer><aside></aside>";
  const { context, height } = await preparePage(browser, validateInput({ html, width: 800 }));
  await context.close();
  assert.equal(height, 1790);
  const bytes = await render(browser, { html, width: 800 });
  assert.equal(bytes.readUInt32BE(16), 800);
  assert.equal(bytes.readUInt32BE(20), height);
  assert.equal(browser.contexts().length, 0);
});

test("blocks scripts, handlers, frames, stylesheets and HTTP/file resource reads in the actual browser", async () => {
  let requests = 0;
  const trap = http.createServer((_request, response) => {
    requests++;
    response.end(PNG);
  });
  trap.listen(0, "127.0.0.1");
  await once(trap, "listening");
  const url = `http://127.0.0.1:${trap.address().port}`;
  const directory = await mkdtemp(path.join(os.tmpdir(), "renderer-proof-"));
  const file = path.join(directory, "secret.png");
  await writeFile(file, PNG);
  const { context, page } = await preparePage(
    browser,
    validateInput({
      html: `
    <meta http-equiv="Content-Security-Policy" content="default-src * data: 'unsafe-inline'">
    <script>globalThis.executed=true;fetch('${url}/script')</script>
    <link rel="stylesheet" href="${url}/sheet">
    <style>@import url('${url}/import');body{background-image:url('${url}/css')}</style>
    <body onload="globalThis.executed=true"><h1 id="title">静态内容</h1>
    <img id="remote" src="${url}/image" onerror="globalThis.executed=true">
    <img id="local" src="file://${file}">
    <img id="data" src="data:image/png;base64,${PNG.toString("base64")}">
    <iframe src="${url}/frame"></iframe><iframe src="file://${file}"></iframe>
    <iframe srcdoc="<script>parent.executed=true</script>"></iframe>
    <object data="file://${file}"></object>
    <svg><image href="${url}/svg"/></svg>
  `,
      width: 700,
    }),
  );
  try {
    assert.equal(await page.evaluate(() => globalThis.executed), undefined);
    assert.equal(await page.locator("#title").textContent(), "静态内容");
    assert.deepEqual(await page.evaluate(() => ["remote", "local", "data"].map((id) => document.getElementById(id).naturalWidth)), [0, 0, 1]);
    assert.ok(page.frames().every((frame) => ["", "about:blank", "about:srcdoc", "chrome-error://chromewebdata/"].includes(frame.url())));
    assert.equal(requests, 0);
  } finally {
    await context.close();
    trap.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("does not follow document redirects or retain data between requests", async () => {
  let requests = 0;
  const trap = http.createServer((_request, response) => {
    requests++;
    response.end("not allowed");
  });
  trap.listen(0, "127.0.0.1");
  await once(trap, "listening");
  try {
    // Chromium may reject this document while aborting its main-frame navigation.
    // A failed render is acceptable; opening the supplied URL is not.
    const prepared = await preparePage(
      browser,
      validateInput({
        html: `<meta http-equiv="refresh" content="0;url=http://127.0.0.1:${trap.address().port}/"><script>localStorage.setItem('leak','yes')</script><p>safe</p>`,
      }),
    ).catch(() => undefined);
    if (prepared) {
      try {
        await prepared.page.waitForTimeout(100);
        assert.ok(["about:blank", "chrome-error://chromewebdata/"].includes(prepared.page.url()));
      } finally {
        await prepared.context.close();
      }
    }
    assert.equal(requests, 0);
    assert.equal(browser.contexts().length, 0);
  } finally {
    trap.close();
  }
  const next = await preparePage(browser, validateInput({ html: "<p>fresh</p>" }));
  try {
    assert.equal(await next.page.evaluate(() => globalThis.executed), undefined);
  } finally {
    await next.context.close();
  }
});

test("rejects oversized content and invalid dimensions, and closes contexts on errors", async () => {
  for (const input of [
    { html: "" },
    { html: "中".repeat(70_000) },
    { html: "x", width: 1441 },
    { html: "x", width: 700.1 },
    { html: "x", url: "http://localhost" },
  ]) {
    assert.throws(() => validateInput(input));
  }
  await assert.rejects(() => render(browser, { html: "<div style='height:9000px'>too tall</div>" }), /document_too_tall/);
  assert.equal(browser.contexts().length, 0);
});

test("serves only the existing render contract and health endpoint over a Unix socket", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "renderer-http-"));
  const socketPath = path.join(directory, "http.sock");
  const server = createServer({ idleMs: 50 });
  server.listen(socketPath);
  await once(server, "listening");
  async function request(method, requestPath, body, contentType = "application/json") {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath, method, path: requestPath, headers: { "content-type": contentType } }, async (res) => {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, type: res.headers["content-type"], bytes: Buffer.concat(chunks) });
      });
      req.on("error", reject);
      req.end(body);
    });
  }
  try {
    assert.equal((await request("GET", "/health")).status, 200);
    assert.equal((await request("GET", "/render")).status, 404);
    assert.equal((await request("POST", "/render", "bad", "text/html")).status, 415);
    assert.equal((await request("POST", "/render", "bad")).status, 400);
    assert.equal((await request("POST", "/render", JSON.stringify({ html: "<p>test</p>", width: 100 }))).status, 400);
    // An interrupted upload must release the slot for the next independent render.
    const interrupted = http.request({ socketPath, method: "POST", path: "/render", headers: { "content-type": "application/json", "content-length": 10000 } });
    const closed = new Promise((resolve) => interrupted.once("close", resolve));
    interrupted.on("error", () => {});
    interrupted.write("{");
    await new Promise((resolve) => setTimeout(resolve, 30));
    interrupted.destroy();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 30));
    const result = await request("POST", "/render", JSON.stringify({ html: "<h1>合成日报</h1>", width: 640 }));
    assert.equal(result.status, 200);
    assert.equal(result.type, "image/png");
    assert.equal(result.bytes.readUInt32BE(16), 640);
  } finally {
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("renders Markdown with its tables, code and formulas through the same static page", async () => {
  const markdown = [
    "# 周报 🎉",
    "",
    "| 项目 | 状态 |",
    "| --- | --- |",
    "| 渲染 | **完成** |",
    "",
    "```ts",
    "const answer: number = 42;",
    "```",
    "",
    "行内公式 $E = mc^2$，块级公式：",
    "",
    "$$\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$$",
  ].join("\n");
  const document = markdownDocument(markdown);
  assert.match(document, /<table>/);
  assert.match(document, /class="hljs-keyword"/);
  assert.match(document, /class="katex/);
  // KaTeX's fonts travel inside the page, which loads nothing.
  assert.match(document, /data:font\/woff2;base64,/);
  assert.doesNotMatch(document, /url\(fonts\//);
  const bytes = await render(browser, { markdown, width: 720 });
  assert.equal(bytes.readUInt32BE(16), 720);
  assert.equal(browser.contexts().length, 0);
});

test("shows HTML and outside pictures in Markdown as text, and keeps formulas inside their bounds", () => {
  const document = markdownDocument(
    '<img src=x onerror="alert(1)"> ![远程图](https://example.com/a.png) [链接](javascript:alert(1)) $\\href{https://example.com}{x}$',
  );
  assert.doesNotMatch(document, /<img src=x/);
  assert.match(document, /&lt;img src=x/);
  assert.doesNotMatch(document, /https:\/\/example\.com\/a\.png/);
  assert.match(document, /远程图/);
  assert.doesNotMatch(document, /href="javascript:/);
  assert.doesNotMatch(document, /href="https:\/\/example\.com"/);
  // No formula is set without the theme's stylesheet: a page with none carries no KaTeX fonts.
  assert.doesNotMatch(markdownDocument("没有公式"), /woff2/);
  for (const input of [{ markdown: "" }, { markdown: "x".repeat(LIMITS.markdownBytes + 1) }, { markdown: "x", html: "<p>x</p>" }, {}])
    assert.throws(() => validateInput(input));
  assert.equal(validateInput({ markdown: "x" }).width, 800);
});

// A picture to draw on travels beside the page as base64 and is referred to as attachment:N.
test("draws over a picture the request carries, without counting it against the page", async () => {
  // 1×1 opaque blue PNG, stretched under a red circle.
  const blue = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC", "base64");
  const html =
    '<style>body{margin:0}</style><div style="position:relative;width:600px;height:300px"><img src="attachment:0" style="position:absolute;inset:0;width:100%;height:100%">' +
    '<svg viewBox="0 0 600 300" style="position:absolute;inset:0;width:100%;height:100%"><circle cx="300" cy="150" r="60" fill="#ff0000"/></svg></div>';
  const bytes = await render(browser, { html, width: 600, height: 300, images: [blue.toString("base64")] });
  assert.equal(bytes.readUInt32BE(16), 600);
  assert.equal(bytes.readUInt32BE(20), 300);
  // Read two pixels back in a separate page that may run scripts.
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const [center, corner] = await page.evaluate(
      async (src) => {
        const image = new Image();
        image.src = src;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const draw = canvas.getContext("2d");
        draw.drawImage(image, 0, 0);
        return [[...draw.getImageData(300, 150, 1, 1).data], [...draw.getImageData(5, 5, 1, 1).data]];
      },
      `data:image/png;base64,${bytes.toString("base64")}`,
    );
    assert.deepEqual(center.slice(0, 3), [255, 0, 0]);
    assert.deepEqual(corner.slice(0, 3), [0, 0, 255]);
  } finally {
    await context.close();
  }
  // The page alone stays bounded; the picture is checked on its own.
  assert.throws(() => validateInput({ markdown: "x", images: [blue.toString("base64")] }), /invalid_input/);
  assert.throws(() => validateInput({ html: "<p>x</p>", images: [Buffer.from("not a picture").toString("base64")] }), /invalid_images/);
  assert.throws(() => validateInput({ html: "<p>x</p>", images: [] }), /invalid_images/);
  assert.throws(() => validateInput({ html: "<p>x</p>", images: Array(LIMITS.images + 1).fill(blue.toString("base64")) }), /invalid_images/);
  assert.throws(() => validateInput({ html: "<p>x</p>", images: ["%%%"] }), /invalid_images/);
  assert.throws(
    () => validateInput({ html: "<p>x</p>", images: [Buffer.concat([blue, Buffer.alloc(LIMITS.imageBytes)]).toString("base64")] }),
    /invalid_images/,
  );
  for (const height of [0, 1.5, LIMITS.maxHeight + 1]) assert.throws(() => validateInput({ html: "<p>x</p>", height }), /invalid_height/);
  // A token past the carried pictures stays as written, and so loads nothing.
  assert.match(validateInput({ html: '<img src="attachment:1">', images: [blue.toString("base64")] }).html, /src="attachment:1"/);
});

test("starts the browser for the first render and closes it once idle", async () => {
  const launched = [];
  const directory = await mkdtemp(path.join(os.tmpdir(), "renderer-idle-"));
  const socketPath = path.join(directory, "http.sock");
  const server = createServer({
    idleMs: 50,
    launch: async () => {
      const value = await launchBrowser();
      launched.push(value);
      return value;
    },
  });
  server.listen(socketPath);
  await once(server, "listening");
  const post = (body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ socketPath, method: "POST", path: "/render", headers: { "content-type": "application/json" } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  try {
    assert.equal(launched.length, 0);
    assert.equal(await post({ markdown: "# 一" }), 200);
    assert.equal(await post({ markdown: "# 二" }), 200);
    assert.equal(launched.length, 1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(launched[0].isConnected(), false);
    assert.equal(await post({ html: "<p>三</p>" }), 200);
    assert.equal(launched.length, 2);
  } finally {
    server.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await rm(directory, { recursive: true, force: true });
  }
});
