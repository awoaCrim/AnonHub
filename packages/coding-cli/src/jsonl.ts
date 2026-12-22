import { StringDecoder } from "node:string_decoder";

import type { Json } from "./protocol.js";

/** A line's JSON object; undefined for anything else (a log line, half a line, a bare value). */
export function parseObject(line: string): Json | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
}

/** Cuts a byte stream into lines; a character or a line split between two chunks is put together again. */
export class LineSplitter {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";

  push(chunk: Buffer): string[] {
    const lines = (this.pending + this.decoder.write(chunk)).split("\n");
    this.pending = lines.pop() ?? "";
    return lines.map(withoutReturn).filter((line) => line.trim());
  }

  /** The last line, when the stream ended without a line end. */
  end(): string[] {
    const rest = withoutReturn(this.pending + this.decoder.end());
    this.pending = "";
    return rest.trim() ? [rest] : [];
  }
}

/** A whole transcript's rows. Only its last line may be unfinished (the session is writing it); any other that is no JSON object is damage, not skipped. */
export function parseTranscript(text: string): Json[] {
  const lines = text.split("\n").filter((line) => line.trim());
  return lines.flatMap((line, index) => {
    const row = parseObject(line);
    if (!row && index < lines.length - 1) throw new Error(`会话记录的第 ${index + 1} 行不是 JSON 对象`);
    return row ? [row] : [];
  });
}

function withoutReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}
