import { AppError } from "@yesimbot/foundation";
import { afterEach, describe, expect, it, vi } from "vitest";

import { annotationPage, createAnnotateTool, outputSize } from "../src/workspace/annotate.js";

// 1×1 PNG: what the fake renderer answers.
const PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXYsAAAAASUVORK5CYII=", "base64"));
const uri = "artifact://annotate_image/annotate_image.png";
const image = "asset://0123456789abcdef0123456789abcdef";

/** A PNG header that says `width`×`height`: enough for the size check, the renderer is faked. */
function pngOf(width: number, height: number): Uint8Array {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes[24] = 8;
  bytes[25] = 2;
  return bytes;
}

function fixture(source: Uint8Array | Error = pngOf(2560, 1600)) {
  const put = vi.fn(async () => uri);
  const forTool = vi.fn(() => ({ put }));
  const openStrict = vi.fn(async () => {
    if (source instanceof Error) throw source;
    return { bytes: source };
  });
  const resources = {
    maxBytes: 5 * 1024 * 1024,
    artifacts: { forTool },
    detectImageMediaType: vi.fn((bytes: Uint8Array) => (Buffer.from(bytes).equals(Buffer.from(PNG)) ? "image/png" : undefined)),
    openStrict,
  };
  const request = vi.fn(async () => new Response(PNG, { headers: { "Content-Type": "image/png" } }));
  vi.stubGlobal("fetch", request);
  const tool = createAnnotateTool("http://renderer.internal/render", resources as never);
  const body = () => JSON.parse(String((request.mock.calls[0] as unknown as [URL, { body: string }])[1].body)) as Record<string, unknown>;
  return { tool, put, forTool, request, openStrict, body };
}

const execution = { turnId: "turn", toolCallId: "call", messages: [] } as never;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("annotate_image", () => {
  it("draws the marks in the source's pixels over the chat picture, scaled to the renderer's width", async () => {
    const f = fixture();
    const result = await f.tool.execute(
      {
        image,
        marks: [
          {
            path: [
              [100, 200],
              [400, 260],
              [900, 300],
            ],
            label: "路线",
          },
          { at: [900, 300], color: "yellow", label: "终点 <A&B>" },
          { box: [10, 400, 300, 200] },
        ],
      },
      execution,
    );
    expect(f.openStrict).toHaveBeenCalledWith(image, expect.any(AbortSignal), undefined, 5 * 1024 * 1024);
    const body = f.body();
    // 2560×1600 fits the renderer at 1440×900; the picture travels beside the page.
    expect(body).toMatchObject({ width: 1440, height: 900, images: [Buffer.from(pngOf(2560, 1600)).toString("base64")] });
    const html = String(body.html);
    expect(html).toContain('src="attachment:0"');
    expect(html).toContain('viewBox="0 0 2560 1600"');
    expect(html).toContain('points="100,200 400,260 900,300"');
    expect(html).toContain("<polygon");
    expect(html).toContain('<circle cx="900" cy="300"');
    expect(html).toContain('stroke="yellow"');
    expect(html).toContain("终点 &lt;A&amp;B&gt;");
    expect(html).toContain('<rect x="10" y="400" width="300" height="200"');
    expect(f.forTool).toHaveBeenCalledWith("annotate_image");
    expect(result).toMatchObject({ ok: true, uri, sourceWidth: 2560, sourceHeight: 1600, sendMessageMarkup: `<img src="${uri}"/>` });
  });

  it("puts a numbered grid on the picture to read positions from, finer when given a step", async () => {
    const f = fixture(pngOf(1000, 600));
    await f.tool.execute({ image, grid: true }, execution);
    const html = String(f.body().html);
    // About ten lines across the longer side, at round numbers, each labelled.
    expect(html).toContain('<line x1="100" y1="0" x2="100" y2="600"/>');
    expect(html).toContain(">900</text>");
    expect(html).toContain('<line x1="0" y1="500" x2="1000" y2="500"/>');

    const fine = annotationPage({ width: 607, height: 460 }, { width: 607, height: 460 }, { grid: 25 });
    expect(fine).toContain('<line x1="25" y1="0" x2="25" y2="460"/>');
    // Only every other line is labelled, and none past the right edge.
    expect(fine).not.toContain(">25</text>");
    expect(fine).toContain(">50</text>");
    expect(fine).toContain('<line x1="600" y1="0" x2="600" y2="460"/>');
    expect(fine).not.toContain(">600</text>");
  });

  it("puts a label on the other side when it would run off the picture", () => {
    const page = (x: number) => annotationPage({ width: 800, height: 600 }, { width: 800, height: 600 }, { marks: [{ at: [x, 300], label: "这里" }] });
    expect(page(100)).toContain('text-anchor="start"');
    expect(page(780)).toContain('text-anchor="end"');
  });

  it("keeps lines the same size on the output, whatever the picture's size", () => {
    const small = annotationPage({ width: 800, height: 600 }, { width: 800, height: 600 }, { marks: [{ box: [1, 2, 3, 4] }] });
    const large = annotationPage({ width: 2880, height: 1800 }, { width: 1440, height: 900 }, { marks: [{ box: [1, 2, 3, 4] }] });
    expect(small).toContain('stroke-width="3"');
    expect(large).toContain('stroke-width="6"');
  });

  it.each([
    [{ image }, "nothing_to_draw"],
    [{ image: "https://example.com/a.png", grid: true }, "invalid_image_uri"],
  ])("refuses %j before reading anything", async (input, error) => {
    const f = fixture();
    expect(await f.tool.execute(input, execution)).toMatchObject({ ok: false, error });
    expect(f.openStrict).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it.each([
    [new AppError("resource_too_large", { effect: "none" }), "image_too_large"],
    [new Error("gone"), "image_unreadable"],
    [Uint8Array.from(Buffer.from("not a picture")), "not_an_image"],
    [pngOf(10, 9000), "image_too_tall"],
  ])("tells why a picture cannot be drawn on (%#)", async (source, error) => {
    const f = fixture(source);
    expect(await f.tool.execute({ image, grid: true }, execution)).toMatchObject({ ok: false, error });
    expect(f.request).not.toHaveBeenCalled();
  });

  it("keeps a picture's own size when the renderer can take it, and fits a large or narrow one", () => {
    expect(outputSize(800, 600)).toEqual({ width: 800, height: 600 });
    expect(outputSize(2560, 1600)).toEqual({ width: 1440, height: 900 });
    expect(outputSize(300, 200)).toEqual({ width: 480, height: 320 });
    expect(outputSize(1000, 20000)).toBeUndefined();
  });
});
