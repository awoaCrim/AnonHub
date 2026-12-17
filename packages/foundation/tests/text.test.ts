import { describe, expect, it } from "vitest";

import { cleanTerminalText, stripInvisible, withoutTracking } from "../src/text.js";

describe("cleanTerminalText", () => {
  it("drops colour codes and keeps a rewritten line as it last stood", () => {
    expect(cleanTerminalText("\u001b[1mIP质量\u001b[36m报告\u001b[0m")).toBe("IP质量报告");
    expect(cleanTerminalText("下载  10%\r下载  50%\r下载 100%\nok\r\n")).toBe("下载 100%\nok\n");
    expect(cleanTerminalText("\r\r\r\r####\n")).toBe("####\n");
  });

  it("keeps a line repeated many times once, with the count", () => {
    expect(cleanTerminalText(["start", ...Array(40).fill("waiting..."), "done"].join("\n"))).toBe("start\nwaiting...\n（上一行又重复了 39 次）\ndone");
    expect(cleanTerminalText("a\na\nb")).toBe("a\na\nb");
    expect(cleanTerminalText("a\n\n\n\nb")).toBe("a\n\nb");
  });

  it("leaves ordinary output alone", () => {
    const text = "  PID TTY\n    1 ?\n";
    expect(cleanTerminalText(text)).toBe(text);
  });
});

describe("stripInvisible", () => {
  it("removes the padding marketing mail puts in its preview", () => {
    expect(stripInvisible("Access frontier models. ‍͏ ͏ ‍͏ ͏ ‍͏ ͏")).toBe("Access frontier models. ");
    expect(stripInvisible("零​宽﻿")).toBe("零宽");
  });
});

describe("withoutTracking", () => {
  it("removes share and click tracking from a link and keeps the rest", () => {
    expect(withoutTracking("https://www.bilibili.com/video/BV1r5kizoEc3?spm_id_from=333.788.recommend_more_video.0")).toBe(
      "https://www.bilibili.com/video/BV1r5kizoEc3",
    );
    expect(withoutTracking("https://a.example/p?id=3&utm_source=x&utm_medium=y")).toBe("https://a.example/p?id=3");
    expect(withoutTracking("https://a.example/p?id=3")).toBe("https://a.example/p?id=3");
    expect(withoutTracking("not a url")).toBe("not a url");
  });
});

it("keeps the spacing of text that has no invisible characters", () => {
  expect(stripInvisible("    indented  code")).toBe("    indented  code");
  expect(stripInvisible("a ​ b")).toBe("a b");
});
