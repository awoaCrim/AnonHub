import { errorFields, logger } from "@yesimbot/foundation";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";

const log = logger("yesimbot.device-screenshot");
/** A desktop picture this small goes as it is. */
const SMALL_BYTES = 256 * 1024;
/** What a picture may take: the first quality within it is used, the last one whatever it takes. */
const TARGET_BYTES = 768 * 1024;
const QUALITIES = [80, 65, 50] as const;

/**
 * A desktop screenshot for the way to the gateway. The desktop drivers only make PNGs, megabytes on a large screen, and
 * everything else on the connection waits while one is sent; as a JPEG it is about a quarter. The size in pixels stays:
 * the bot's click points are pixels of this picture.
 */
export function compactScreenshot<T extends { data?: string; mediaType?: string }>(output: T): T {
  if (output.mediaType !== "image/png" || !output.data) return output;
  const png = Buffer.from(output.data, "base64");
  if (png.length <= SMALL_BYTES) return output;
  try {
    const { data, width, height } = PNG.sync.read(png);
    let picture: Buffer = png;
    for (const quality of QUALITIES) {
      picture = jpeg.encode({ data, width, height }, quality).data;
      if (picture.length <= TARGET_BYTES) break;
    }
    return picture.length < png.length ? { ...output, data: picture.toString("base64"), mediaType: "image/jpeg" } : output;
  } catch (error) {
    // What the picture follows has already happened on the computer: it is told with the picture as it came.
    log.warn("device_screenshot.not_compacted", { ...errorFields(error) });
    return output;
  }
}
