import type { AgentTool } from "@yesimbot/agent-runtime";
import { AppError, detectImageType, imageDimensions } from "@yesimbot/foundation";
import type { ChannelResources } from "koishi-plugin-yesimbot/kernel";
import { z } from "zod/v4";

import { WORKSPACE_ERRORS } from "./errors.js";
import { RENDER_TIMEOUT_MS, requestPng, type RenderOutput, type RenderResources } from "./render.js";

/** The renderer carries a picture up to this size. */
const MAX_SOURCE_BYTES = 5 * 1024 * 1024;
const MIN_WIDTH = 480;
const MAX_WIDTH = 1440;
const MAX_HEIGHT = 8000;
const MAX_MARKS = 200;
const MAX_POINTS = 500;
const DEFAULT_COLOR = "#ff3b30";
/** Sizes on the output picture, in its pixels: what a reader sees whatever the source's size. */
const LINE = 3;
const RING = 18;
const FONT = 18;

const POINT = z.tuple([z.number(), z.number()]);
const LABEL = z.string().min(1).max(100).describe("写在旁边的字").optional();
const COLOR = z
  .string()
  .regex(/^(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}|[a-zA-Z]{3,20})$/)
  .describe("默认红色")
  .optional();

// Three kinds of mark, told apart by their position field; how they look is decided here.
const MARK = z.union([
  z.strictObject({ at: POINT.describe("圈出 [x, y]"), r: z.number().positive().optional().describe("圈的半径，默认小圈"), label: LABEL, color: COLOR }),
  z.strictObject({ path: z.array(POINT).min(2).max(MAX_POINTS).describe("路线依次经过的点，终点带箭头"), label: LABEL, color: COLOR }),
  z.strictObject({
    box: z.tuple([z.number(), z.number(), z.number().positive(), z.number().positive()]).describe("框住 [x, y, 宽, 高]"),
    label: LABEL,
    color: COLOR,
  }),
]);

const INPUT_SCHEMA = z.strictObject({
  image: z.string().min(1).describe("图片的 asset:// 或 artifact:// URI，原样传入"),
  marks: z.array(MARK).max(MAX_MARKS).optional().describe("坐标按原图像素，左上角 (0, 0)"),
  grid: z
    .union([z.boolean(), z.int().min(10)])
    .optional()
    .describe("加带数字的坐标网格；写数字是网格间距（像素）"),
});

type Input = z.infer<typeof INPUT_SCHEMA>;

type Mark = z.infer<typeof MARK>;

type Size = { readonly width: number; readonly height: number };

type AnnotateResources = RenderResources & Pick<ChannelResources, "openStrict">;

type AnnotateOutput = RenderOutput | { ok: true; uri: string; sourceWidth: number; sourceHeight: number; [key: string]: unknown };

/** The page the renderer draws: the picture at its output size, with the marks on top in its own pixel coordinates. */
export function annotationPage(source: Size, output: Size, input: Pick<Input, "marks" | "grid">): string {
  // Source pixels per output pixel: lines and letters keep their size on the output.
  const scale = Math.max(source.width, source.height) / Math.max(output.width, output.height);
  const marks = [
    ...(input.grid ? [grid(source, scale, typeof input.grid === "number" ? input.grid : undefined)] : []),
    ...(input.marks ?? []).map((mark) => markSvg(mark, source, scale)),
  ].join("");
  return (
    `<style>html,body{margin:0;padding:0;background:#000}</style>` +
    `<div style="position:relative;width:${output.width}px;height:${output.height}px">` +
    `<img src="attachment:0" style="position:absolute;inset:0;width:100%;height:100%;display:block">` +
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${source.width} ${source.height}" preserveAspectRatio="none" ` +
    `style="position:absolute;inset:0;width:100%;height:100%;overflow:hidden">${marks}</svg></div>`
  );
}

/** The output size: the picture's own when it fits the renderer, else scaled to fit. */
export function outputSize(width: number, height: number): Size | undefined {
  let scale = Math.min(1, MAX_WIDTH / width, MAX_HEIGHT / height);
  if (width * scale < MIN_WIDTH) scale = MIN_WIDTH / width;
  const size = { width: Math.round(width * scale), height: Math.max(1, Math.round(height * scale)) };
  return size.height > MAX_HEIGHT ? undefined : size;
}

export function createAnnotateTool(url: string, resources: AnnotateResources): AgentTool<Input, AnnotateOutput> {
  const endpoint = new URL(url);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new AppError(WORKSPACE_ERRORS.workspace_renderer_url_invalid, { effect: "none" });
  }
  return {
    name: "annotate_image",
    description:
      "在已有的图片上标注：at 圈出位置，path 画路线（终点带箭头），box 框住区域，都可带 label。" +
      "别人问图上的东西在哪、怎么走、怎么点时，直接画在图上回答，比文字描述清楚；自己直接做，不要委派后台任务。" +
      "位置拿不准时先只带 grid 调用一次，从网格图上读出坐标再画；画完看一眼结果，偏了就改坐标重画。" +
      "要发出图片，把返回的 sendMessageMarkup 原文作为 send_message 的一个 text 单元发送。",
    inputSchema: INPUT_SCHEMA,
    execute: async (input, execution) => {
      if (!input.grid && !input.marks?.length) return { ok: false, error: "nothing_to_draw", message: "marks 和 grid 至少要有一个。" };
      if (!/^(asset|artifact):\/\//.test(input.image)) return { ok: false, error: "invalid_image_uri", message: "image 只能是 asset:// 或 artifact:// URI。" };
      const signal = AbortSignal.any([AbortSignal.timeout(RENDER_TIMEOUT_MS), ...(execution.abortSignal ? [execution.abortSignal] : [])]);
      let bytes: Uint8Array;
      try {
        bytes = (await resources.openStrict(input.image, signal, undefined, MAX_SOURCE_BYTES)).bytes;
      } catch (cause) {
        if (cause instanceof AppError && cause.code === "resource_too_large") return { ok: false, error: "image_too_large", message: "图片超过 5 MB。" };
        return { ok: false, error: execution.abortSignal?.aborted ? "aborted" : "image_unreadable" };
      }
      const size = detectImageType(bytes) ? imageDimensions(bytes) : undefined;
      if (!size) return { ok: false, error: "not_an_image", message: "只能标注 PNG、JPEG、GIF 或 WebP 图片。" };
      const output = outputSize(size.width, size.height);
      if (!output) return { ok: false, error: "image_too_tall", message: "图片太窄太长，画不下。" };
      const result = await requestPng(
        endpoint,
        { html: annotationPage(size, output, input), width: output.width, height: output.height, images: [Buffer.from(bytes).toString("base64")] },
        resources,
        "annotate_image",
        signal,
        execution.abortSignal,
      );
      // The marks are in the source's pixels; the picture may come out smaller.
      return result.ok ? { ...result, sourceWidth: size.width, sourceHeight: size.height } : result;
    },
  };
}

function escape(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function n(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/** The step of a grid with about ten lines across the longer side, as a round number. */
function gridStep(width: number, height: number): number {
  const target = Math.max(width, height) / 10;
  const power = 10 ** Math.floor(Math.log10(target));
  return [1, 2, 5, 10].map((m) => m * power).find((step) => step >= target) ?? 10 * power;
}

function grid(source: Size, scale: number, chosen?: number): string {
  const { width, height } = source;
  const stroke = scale;
  const font = (FONT - 4) * scale;
  // Never more lines than the output has room for.
  const step = Math.max(chosen ?? gridStep(width, height), Math.ceil(Math.max(width, height) / 100));
  const lines: string[] = [];
  const labels: string[] = [];
  // A fine grid labels only every few lines, so the numbers do not run into each other.
  const every = Math.max(1, Math.ceil((font * 2.5) / step));
  const labelled = (value: number) => (value / step) % every === 0;
  for (let x = step; x < width; x += step) {
    lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${height}"/>`);
    // A label that would run off the right edge is left out; the line still shows where it is.
    if (labelled(x) && x + stroke * 2 + font * 0.6 * String(x).length <= width) labels.push(`<text x="${n(x + stroke * 2)}" y="${n(font * 1.1)}">${x}</text>`);
  }
  for (let y = step; y < height; y += step) {
    lines.push(`<line x1="0" y1="${y}" x2="${width}" y2="${y}"/>`);
    if (labelled(y)) labels.push(`<text x="${n(stroke * 2)}" y="${n(y - stroke * 2)}">${y}</text>`);
  }
  return (
    `<g stroke="#00e5ff" stroke-opacity="0.7" stroke-width="${n(stroke)}">${lines.join("")}</g>` +
    `<g fill="#00e5ff" stroke="#000" stroke-width="${n(font / 6)}" paint-order="stroke" font-size="${n(font)}" font-family="sans-serif">${labels.join("")}</g>`
  );
}

/** A label beside a point: to its right, or to its left when it would run off the picture; kept inside top and bottom. */
function label(text: string, x: number, y: number, gap: number, color: string, source: Size, scale: number): string {
  const font = FONT * scale;
  // CJK characters are about as wide as the font size, Latin ones a little over half.
  const width = [...text].reduce((sum, char) => sum + (char.charCodeAt(0) > 0x2e80 ? font : font * 0.6), 0);
  const left = x + gap + width > source.width && x - gap - width >= 0;
  const baseline = Math.min(Math.max(y + font * 0.35, font), source.height - font * 0.3);
  return (
    `<text x="${n(left ? x - gap : x + gap)}" y="${n(baseline)}" text-anchor="${left ? "end" : "start"}" font-size="${n(font)}" fill="${color}" ` +
    `stroke="#000" stroke-width="${n(font / 6)}" paint-order="stroke" font-family="'Noto Sans CJK SC', sans-serif" font-weight="700">${escape(text)}</text>`
  );
}

function markSvg(mark: Mark, source: Size, scale: number): string {
  const color = mark.color ?? DEFAULT_COLOR;
  const width = LINE * scale;
  const stroke = `stroke="${color}" stroke-width="${n(width)}" stroke-linecap="round" stroke-linejoin="round" fill="none"`;
  if ("at" in mark) {
    const [x, y] = mark.at;
    const r = mark.r ?? RING * scale;
    return `<circle cx="${n(x)}" cy="${n(y)}" r="${n(r)}" ${stroke}/>` + (mark.label ? label(mark.label, x, y, r + width * 2, color, source, scale) : "");
  }
  if ("box" in mark) {
    const [x, y, w, h] = mark.box;
    // The label sits above the box, or just inside its top edge when there is no room above.
    const font = FONT * scale;
    const above = y - font >= font * 0.5;
    return (
      `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" ${stroke}/>` +
      (mark.label ? label(mark.label, x, above ? y - font * 0.75 : y + font * 0.9, width * 2, color, source, scale) : "")
    );
  }
  const points = mark.path;
  const [x1, y1] = points[points.length - 2]!;
  const [x2, y2] = points[points.length - 1]!;
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const head = width * 6;
  const wing = (side: number) => `${n(x2 - head * Math.cos(angle + side * 0.45))},${n(y2 - head * Math.sin(angle + side * 0.45))}`;
  return (
    `<polyline points="${points.map(([x, y]) => `${n(x)},${n(y)}`).join(" ")}" ${stroke}/>` +
    `<polygon points="${n(x2)},${n(y2)} ${wing(1)} ${wing(-1)}" fill="${color}"/>` +
    (mark.label ? label(mark.label, x2, y2, head, color, source, scale) : "")
  );
}
