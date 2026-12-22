import { expect, it } from "vitest";

import { LineSplitter, parseObject, parseTranscript } from "../src/jsonl.js";
import { resolveProgram, type Lookup } from "../src/process.js";

const windows = (files: Record<string, string>): Lookup => ({
  platform: "win32",
  env: { Path: '"C:\\npm";C:\\nodejs' },
  exists: (path) => path in files,
  read: (path) => files[path]!,
});
const shim = (target: string) =>
  `@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ${target} %*\r\n`;

it("starts on Windows what npm's launcher starts, so no shell reads the message", () => {
  const files = {
    "C:\\npm\\codex.cmd": shim('"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js"'),
    "C:\\npm\\claude.cmd": shim('"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"  '),
    "C:\\nodejs\\node.exe": "",
  };
  expect(resolveProgram("codex", windows(files))).toEqual({
    file: "C:\\nodejs\\node.exe",
    args: ["C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js"],
  });
  expect(resolveProgram("codex", windows({ ...files, "C:\\npm\\node.exe": "" })).file).toBe("C:\\npm\\node.exe");
  expect(resolveProgram("claude", windows(files))).toEqual({
    file: "C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
    args: [],
  });
  expect(resolveProgram("claude", windows({ "C:\\npm\\claude.exe": "" }))).toEqual({ file: "C:\\npm\\claude.exe", args: [] });
  expect(() => resolveProgram("codex", windows({}))).toThrow("没有安装 codex");
  expect(() => resolveProgram("codex", windows({ "C:\\npm\\codex.cmd": "@echo hi" }))).toThrow("不是 npm 生成的启动文件");
});

it("puts lines and characters cut by a read together again", () => {
  const bytes = Buffer.from('{"a":"中文"}\r\n\nplain\n{"b":1}');
  const splitter = new LineSplitter();
  const lines = [...bytes].flatMap((byte) => splitter.push(Buffer.from([byte])));
  expect([...lines, ...splitter.end()]).toEqual(['{"a":"中文"}', "plain", '{"b":1}']);
  expect(splitter.end()).toEqual([]);
});

it("takes only JSON objects as rows", () => {
  expect(parseObject('{"a":1}')).toEqual({ a: 1 });
  for (const line of ["", "null", "3", "[1]", '{"a":', "ERROR something"]) expect(parseObject(line)).toBeUndefined();
  expect(parseTranscript('{"a":1}\n{"b":')).toEqual([{ a: 1 }]);
  expect(() => parseTranscript('{"a":\n{"b":1}')).toThrow("第 1 行");
});
