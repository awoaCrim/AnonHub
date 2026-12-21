import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { configureLogging, observeLogs, type LogLevel, type LogRecord } from "@yesimbot/foundation";

const ORDER: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** Which records `read` returns: from `since` to `until` (epoch ms), of `level` or above, of scopes starting with `scope`, holding `text`. */
export interface LogQuery {
  readonly since: number;
  readonly until?: number;
  readonly level?: LogLevel;
  readonly scope?: string;
  readonly text?: string;
}

/**
 * The host's log: its level, the records whoever reads them live gets (the console's log page), and the records kept on
 * disk, one file a day (UTC) in `directory`, for `keepDays` days, so the bot can read what went wrong before a restart.
 */
export class LogFanout {
  private quiet = false;
  private store?: { readonly directory: string; readonly keepDays: number };
  private day?: string;
  private file?: WriteStream;
  private stopKeeping?: () => void;

  /** `level` is Koishi's scale, which `logLevel` uses: 0 nothing, 1 errors, 2 also info and warnings, 3 also debug. */
  public configure(level: number, store?: { directory: string; keepDays: number }): void {
    const named = level >= 3 ? "debug" : level >= 2 ? "info" : "error";
    this.quiet = level <= 0;
    this.store = store;
    configureLogging(this.quiet ? { level: named, sink: () => {} } : { level: named });
    this.stopKeeping?.();
    this.stopKeeping = undefined;
    if (!store || this.quiet) return;
    mkdirSync(store.directory, { recursive: true });
    // Kept beside the sink (stdout), as one more reader of every record.
    this.stopKeeping = observeLogs((record) => this.keep(record));
  }

  public subscribe(listener: (record: LogRecord) => void): () => void {
    return observeLogs((record) => {
      if (!this.quiet) listener(record);
    });
  }

  /** The kept records the query selects, oldest first. */
  public async read(query: LogQuery): Promise<LogRecord[]> {
    if (!this.store) return [];
    const { directory } = this.store;
    const first = new Date(query.since).toISOString().slice(0, 10);
    const last = query.until === undefined ? undefined : new Date(query.until).toISOString().slice(0, 10);
    const days = (await readdir(directory))
      .map((name) => DAY_FILE.exec(name)?.[1])
      .filter((day): day is string => !!day && day >= first && (last === undefined || day <= last))
      .sort();
    const records: LogRecord[] = [];
    for (const day of days) {
      for (const line of (await readFile(join(directory, `${day}.jsonl`), "utf8")).split("\n")) {
        if (!line) continue;
        const record = JSON.parse(line) as LogRecord;
        const at = Date.parse(record.time);
        if (at < query.since || (query.until !== undefined && at > query.until)) continue;
        if (query.level && ORDER[record.level] < ORDER[query.level]) continue;
        if (query.scope && !record.scope.startsWith(query.scope)) continue;
        if (query.text && !line.includes(query.text)) continue;
        records.push(record);
      }
    }
    return records;
  }

  /** Ends the day's file; the host calls it when it stops. */
  public async close(): Promise<void> {
    this.stopKeeping?.();
    this.stopKeeping = undefined;
    const file = this.file;
    this.file = undefined;
    this.day = undefined;
    if (file) await new Promise<void>((resolve) => file.end(resolve));
  }

  private keep(record: LogRecord): void {
    const day = record.time.slice(0, 10);
    if (day !== this.day) this.open(day);
    this.file!.write(JSON.stringify(record) + "\n");
  }

  /** Starts the day's file and removes the files older than `keepDays`. */
  private open(day: string): void {
    const { directory, keepDays } = this.store!;
    this.file?.end();
    this.day = day;
    this.file = createWriteStream(join(directory, `${day}.jsonl`), { flags: "a" });
    const oldest = new Date(Date.parse(day) - (keepDays - 1) * 86_400_000).toISOString().slice(0, 10);
    void readdir(directory)
      .then((names) =>
        Promise.all(names.filter((name) => (DAY_FILE.exec(name)?.[1] ?? day) < oldest).map((name) => rm(join(directory, name), { force: true }))),
      )
      .catch((error: Error) => process.stderr.write(`log files not pruned: ${error.message}\n`));
  }
}
