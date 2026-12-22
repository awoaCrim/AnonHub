import { parentPort, workerData } from "node:worker_threads";

import jpeg from "jpeg-js";
import { PNG } from "pngjs";

/** What a picture may take: the first quality within it is used, the last one whatever it takes. */
const TARGET_BYTES = 768 * 1024;
const QUALITIES = [80, 65, 50] as const;

/** The program of the thread `compactScreenshot` starts: takes a PNG, answers with it as a JPEG. */
const { data, width, height } = PNG.sync.read(Buffer.from(workerData as Uint8Array));
let picture: Uint8Array = jpeg.encode({ data, width, height }, QUALITIES[0]).data;
for (const quality of QUALITIES.slice(1)) {
  if (picture.length <= TARGET_BYTES) break;
  picture = jpeg.encode({ data, width, height }, quality).data;
}
parentPort!.postMessage(picture);
