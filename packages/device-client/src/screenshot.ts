import { extname } from "node:path";
import { Worker } from "node:worker_threads";

import { errorFields, logger } from "@yesimbot/foundation";

const log = logger("yesimbot.device-screenshot");
/** A desktop picture this small goes as it is. */
const SMALL_BYTES = 256 * 1024;

/**
 * A desktop screenshot for the way to the gateway. The desktop drivers only make PNGs, megabytes on a large screen, and
 * everything else on the connection waits while one is sent; as a JPEG it is about a quarter. The size in pixels stays:
 * the bot's click points are pixels of this picture. A 4K screen takes a second or so to encode, in a thread of its own.
 */
export async function compactScreenshot<T extends { data?: string; mediaType?: string }>(output: T): Promise<T> {
  if (output.mediaType !== "image/png" || !output.data) return output;
  const png = Buffer.from(output.data, "base64");
  if (png.length <= SMALL_BYTES) return output;
  try {
    const picture = await encode(png);
    return picture.length < png.length ? { ...output, data: Buffer.from(picture).toString("base64"), mediaType: "image/jpeg" } : output;
  } catch (error) {
    // What the picture follows has already happened on the computer: it is told with the picture as it came.
    log.warn("device_screenshot.not_compacted", { ...errorFields(error) });
    return output;
  }
}

function encode(png: Uint8Array): Promise<Uint8Array> {
  // Beside this module in every form it runs in: the source, the package's dist and the client's bundle.
  const program = new URL(`./screenshot-worker${extname(new URL(import.meta.url).pathname)}`, import.meta.url);
  return new Promise((resolve, reject) => {
    const worker = new Worker(program, { workerData: png });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`screenshot thread ended with code ${code}`)));
  });
}
