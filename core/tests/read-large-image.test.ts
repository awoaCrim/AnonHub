import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createAssistantMessage, createToolMessage } from "@yesimbot/agent-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

const transcode = vi.hoisted(() => ({ fitImageForModel: vi.fn<(...args: unknown[]) => Promise<{ bytes: Uint8Array; mediaType: string } | undefined>>() }));
vi.mock("../src/resources/image-transcode.js", async (original) => ({
  ...(await original<typeof import("../src/resources/image-transcode.js")>()),
  fitImageForModel: transcode.fitImageForModel,
}));

import { hasCompletedImageRead } from "../src/agents/image-read-evidence.js";
import { createReadTool } from "../src/agents/tools.js";
import { MODEL_IMAGE_MAX_BYTES } from "../src/resources/image-transcode.js";
import { ChannelResources } from "../src/resources/index.js";
import { MediaProjections } from "../src/runtimes/media-projection.js";
import { PNG_BYTES } from "./helpers/index.js";

const HAS_FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;
/** A picture larger than a model takes: a PNG signature with 6 MiB behind it. */
const LARGE = new Uint8Array(Buffer.concat([Buffer.from(PNG_BYTES), Buffer.alloc(6 * 1024 * 1024)]));
const roots: string[] = [];

afterEach(async () => {
  transcode.fitImageForModel.mockReset();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function stored(bytes: Uint8Array) {
  const root = await mkdtemp(join(tmpdir(), "yesimbot-large-image-"));
  roots.push(root);
  const resources = new ChannelResources(root, true);
  const id = await resources.assets.put(bytes);
  return { resources, id, uri: `asset://${id}` };
}

describe("a picture larger than a model takes", () => {
  it("reaches the model shrunk, and counts as read for that picture", async () => {
    const { resources, uri } = await stored(LARGE);
    transcode.fitImageForModel.mockImplementation(async (bytes) =>
      (bytes as Uint8Array).byteLength > MODEL_IMAGE_MAX_BYTES ? { bytes: PNG_BYTES, mediaType: "image/png" } : undefined,
    );
    const tool = createReadTool(resources, { mode: "native" });
    const result = await tool.execute({ uri }, { toolCallId: "read", turnId: "turn" } as never);
    const output = await tool.toModelOutput!({ toolCallId: "read", input: { uri }, output: result });
    expect(result).toMatchObject({ mediaType: "image/png", imageMode: "native" });
    expect(result.text).toContain("缩小后的版本");
    expect(output).toMatchObject({
      type: "content",
      value: expect.arrayContaining([{ type: "image-data", data: Buffer.from(PNG_BYTES).toString("base64"), mediaType: "image/png" }]),
    });
    const call = createAssistantMessage([{ type: "tool-call", toolName: "read", toolCallId: "read", input: { uri } }]);
    const receipt = createToolMessage([{ type: "tool-result", toolName: "read", toolCallId: "read", output: output as never }]);
    expect(hasCompletedImageRead([call, receipt], { uri, bytes: LARGE, mediaType: "image/png" })).toBe(true);
  });

  it("is reported too large when it cannot be shrunk", async () => {
    const { resources, uri } = await stored(LARGE);
    transcode.fitImageForModel.mockResolvedValue(undefined);
    const native = createReadTool(resources, { mode: "native" });
    expect(await native.execute({ uri }, { toolCallId: "read", turnId: "turn" } as never)).toMatchObject({
      imageMode: "unavailable",
      error: "resource_too_large",
    });
    const vision = createReadTool(resources, { mode: "vision", visionModel: {} as never });
    expect(await vision.execute({ uri }, { toolCallId: "read", turnId: "turn" } as never)).toMatchObject({ error: "resource_too_large" });
  });

  it("is shrunk before it goes into a message the model sees", async () => {
    const { resources, id } = await stored(LARGE);
    const media = new MediaProjections(undefined, undefined, resources, () => true);
    transcode.fitImageForModel.mockResolvedValue({ bytes: PNG_BYTES, mediaType: "image/png" });
    await expect(media.resolveInputImage(id)).resolves.toEqual({ bytes: PNG_BYTES, mediaType: "image/png" });
    transcode.fitImageForModel.mockResolvedValue(undefined);
    await expect(media.resolveInputImage(id)).resolves.toEqual({ error: "too_large" });
  });
});

describe("fitImageForModel", () => {
  it("keeps a picture that already fits and refuses what it cannot draw", async () => {
    const { fitImageForModel } = await vi.importActual<typeof import("../src/resources/image-transcode.js")>("../src/resources/image-transcode.js");
    await expect(fitImageForModel(PNG_BYTES, "image/png")).resolves.toEqual({ bytes: PNG_BYTES, mediaType: "image/png" });
    await expect(fitImageForModel(LARGE, "image/bmp")).resolves.toBeUndefined();
  });

  it.skipIf(HAS_FFMPEG)("gives up without FFmpeg", async () => {
    const { fitImageForModel } = await vi.importActual<typeof import("../src/resources/image-transcode.js")>("../src/resources/image-transcode.js");
    await expect(fitImageForModel(LARGE, "image/png")).resolves.toBeUndefined();
  });

  it.skipIf(!HAS_FFMPEG)("shrinks a large photo below the model's limit", async () => {
    const { fitImageForModel } = await vi.importActual<typeof import("../src/resources/image-transcode.js")>("../src/resources/image-transcode.js");
    // Noise does not compress: a 3000×3000 PNG of it is far larger than a model takes.
    const png = spawnSync(
      "ffmpeg",
      ["-v", "error", "-f", "lavfi", "-i", "nullsrc=s=3000x3000,geq=random(1)*255:128:128", "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"],
      {
        maxBuffer: 1 << 26,
      },
    ).stdout;
    expect(png.byteLength).toBeGreaterThan(MODEL_IMAGE_MAX_BYTES);
    const fitted = await fitImageForModel(new Uint8Array(png), "image/png");
    expect(fitted && fitted.bytes.byteLength).toBeLessThanOrEqual(MODEL_IMAGE_MAX_BYTES);
  });
});
