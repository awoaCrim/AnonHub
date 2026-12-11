// oxlint-disable-next-line no-restricted-imports -- 日志过大时整份移到 .old.log，是移动不是写入（规范 03 的例外）
import { createWriteStream, mkdirSync, renameSync, statSync, type WriteStream } from "node:fs";
import { join } from "node:path";

import { app, type UtilityProcess } from "electron";

/** A log past this size is moved to `<name>.old.log` when the app starts, so one earlier launch always stays readable. */
const ROTATE_BYTES = 5 * 1024 * 1024;

const streams = new Map<string, WriteStream>();

/** A log in the app's log folder (%APPDATA%\AnonHub\logs on Windows). Launches append, each starting with a dated line. */
export function logPath(name: string): string {
  return join(app.getPath("logs"), `${name}.log`);
}

/** One log of this launch, opened once. */
export function logFile(name: string): WriteStream {
  let stream = streams.get(name);
  if (!stream) {
    mkdirSync(app.getPath("logs"), { recursive: true });
    const path = logPath(name);
    try {
      if (statSync(path).size > ROTATE_BYTES) renameSync(path, join(app.getPath("logs"), `${name}.old.log`));
    } catch {
      // No log yet.
    }
    stream = createWriteStream(path, { flags: "a" });
    stream.write(`--- ${new Date().toISOString()} AnonHub ${app.getVersion()} ---\n`);
    streams.set(name, stream);
  }
  return stream;
}

/** One line of what the app itself did (mode changes, the device's connection, errors shown), in app.log. */
export function appLog(line: string): void {
  logFile("app").write(`${new Date().toISOString()} ${line}\n`);
  if (!app.isPackaged) process.stdout.write(`${line}\n`);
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
