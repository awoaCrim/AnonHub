import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { join } from "node:path";

import { app, type UtilityProcess } from "electron";

const streams = new Map<string, WriteStream>();

/** A child's log in the app's log folder (%APPDATA%\AnonHub\logs on Windows); each launch of the app starts it over. */
export function logPath(name: string): string {
  return join(app.getPath("logs"), `${name}.log`);
}

/** One log of this launch, opened once. */
export function logFile(name: string): WriteStream {
  let stream = streams.get(name);
  if (!stream) {
    mkdirSync(app.getPath("logs"), { recursive: true });
    stream = createWriteStream(logPath(name), { flags: "w" });
    streams.set(name, stream);
  }
  return stream;
}

/** Keeps a child's output: a packaged app has no console, so without this a failing bot leaves nothing to read. */
export function keepOutput(child: UtilityProcess, name: string): void {
  const log = logFile(name);
  for (const output of [child.stdout, child.stderr])
    output?.on("data", (chunk: Buffer) => {
      log.write(chunk);
      if (!app.isPackaged) process.stdout.write(chunk);
    });
}
