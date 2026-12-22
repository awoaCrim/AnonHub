import { randomBytes } from "node:crypto";

import { configureLogging, type LogRecord } from "@yesimbot/foundation";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { expect, it } from "vitest";

import { compactScreenshot } from "../src/screenshot.js";

/** A picture of flat blocks with `noise` of its rows random, as photos and video are to a PNG. */
function desktop(width: number, height: number, noise: number) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) png.data.set([(x >> 5) * 8, (y >> 5) * 8, 200, 255], (y * width + x) * 4);
  const random = randomBytes(width * Math.floor(height * noise) * 4);
  for (let index = 3; index < random.length; index += 4) random[index] = 255;
  random.copy(png.data);
  return { data: PNG.sync.write(png).toString("base64"), mediaType: "image/png", text: "ok" };
}
const size = (output: { data?: string }) => Buffer.from(output.data!, "base64").length;

it("sends a large desktop picture as a much smaller JPEG of the same size in pixels", async () => {
  const shot = desktop(2560, 1440, 0.12);
  expect(size(shot)).toBeGreaterThan(1_000_000);
  const sent = await compactScreenshot(shot);
  expect(sent).toMatchObject({ mediaType: "image/jpeg", text: "ok" });
  expect(size(sent)).toBeLessThanOrEqual(768 * 1024);
  expect(jpeg.decode(Buffer.from(sent.data!, "base64"), { useTArray: true })).toMatchObject({ width: 2560, height: 1440 });
});

it("leaves small pictures, other formats and results without one as they are", async () => {
  const small = desktop(640, 360, 0);
  expect(await compactScreenshot(small)).toBe(small);
  const photo = { data: "/9j/AAAA", mediaType: "image/jpeg" };
  expect(await compactScreenshot(photo)).toBe(photo);
  const none = { text: "clicked" };
  expect(await compactScreenshot(none)).toBe(none);
});

it("still hands over the result of an action whose picture cannot be read", async () => {
  const records: LogRecord[] = [];
  configureLogging({ sink: (record) => records.push(record) });
  const broken = { data: randomBytes(300 * 1024).toString("base64"), mediaType: "image/png", text: "clicked" };
  expect(await compactScreenshot(broken)).toBe(broken);
  expect(records).toEqual([expect.objectContaining({ event: "device_screenshot.not_compacted" })]);
});

it("lets the client go on with everything else while a large picture is encoded", { timeout: 30_000 }, async () => {
  const shot = desktop(2560, 1440, 0.12);
  let longest = 0;
  let last = performance.now();
  const beat = setInterval(() => {
    longest = Math.max(longest, performance.now() - last);
    last = performance.now();
  }, 5);
  const started = performance.now();
  try {
    expect(await compactScreenshot(shot)).toMatchObject({ mediaType: "image/jpeg" });
  } finally {
    clearInterval(beat);
  }
  expect(longest).toBeLessThan((performance.now() - started) / 2);
});
