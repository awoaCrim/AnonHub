import { builtinToolDeclarations } from "@yesimbot/contracts";
import { expect, it } from "vitest";

import { describeStep, pictureUrl, stepLabel } from "../web/src/lib/work-steps";

it("shows a command in full with its exit code, output and errors", () => {
  const view = describeStep({
    id: "a",
    tool: "computer_exec",
    input: { command: "ssh -o ConnectTimeout=15 denver 'systemctl status komari-agent'", cwd: "/root", timeoutMs: 120000 },
    status: "failed",
    output: {
      status: "succeeded",
      output: { exitCode: 3, stdout: "inactive (dead)", stderr: "Unit komari-agent.service could not be found.", durationMs: 2300 },
    },
  });
  expect(view).toEqual({
    label: "命令行",
    summary: "ssh -o ConnectTimeout=15 denver 'systemctl status komari-agent'",
    command: "ssh -o ConnectTimeout=15 denver 'systemctl status komari-agent'",
    meta: ["目录 /root", "最多等 2 分钟", "退出码 3", "用时 2 秒"],
    outputs: [
      { label: "输出", text: "inactive (dead)" },
      { label: "错误输出", text: "Unit komari-agent.service could not be found.", error: true },
    ],
  });
  expect(
    describeStep({
      id: "b",
      tool: "computer_exec",
      input: { command: "true" },
      status: "ok",
      output: { status: "succeeded", output: { exitCode: 0, stdout: "" } },
    }).meta,
  ).toEqual(["退出码 0", "没有输出"]);
  expect(
    describeStep({
      id: "c",
      tool: "computer_exec",
      input: { command: "rm -rf /" },
      status: "failed",
      output: { status: "rejected", code: "computer_desktop_busy", message: "桌面正在被占用" },
    }).outputs,
  ).toEqual([{ label: "说明", text: "computer_desktop_busy：桌面正在被占用", error: true }]);
});

it("never shows what was typed into a page or the desktop", () => {
  const fill = describeStep({
    id: "a",
    tool: "computer_browser",
    input: { action: "fill", ref: "e3", text: "hunter2" },
    status: "ok",
    output: {
      status: "succeeded",
      output: { action: "fill", completed: true, page: { snapshot: "s", title: "登录", url: "https://app.rainyun.com/login", text: "欢迎" } },
    },
  });
  expect(fill.line).toBe("填写 e3（7 个字，不显示内容）");
  expect(fill.meta).toEqual(["页面：登录 · https://app.rainyun.com/login"]);
  expect(JSON.stringify(fill)).not.toContain("hunter2");
  const desktop = describeStep({
    id: "b",
    tool: "computer_ui",
    input: {
      tool: "sequence",
      args: {
        actions: [
          { tool: "type", args: { ref_id: "@s1:e2", text: "secret-pass" } },
          { tool: "press", args: { combo: "return" } },
        ],
      },
    },
    status: "ok",
    output: { ok: true },
  });
  expect(desktop.summary).toBe("连续操作 2 步");
  expect(desktop.outputs[0]).toEqual({ label: "步骤", text: "1. 输入（11 个字，不显示内容）\n2. 按键 return" });
  expect(JSON.stringify(desktop)).not.toContain("secret-pass");
  for (const tool of ["type", "set_value", "clipboard_set"])
    expect(JSON.stringify(describeStep({ id: "d", tool: "computer_ui", input: { tool, args: { text: "secret-pass" } }, status: "ok" }))).not.toContain(
      "secret-pass",
    );
  // A web terminal's typing may be a password too.
  const terminal = describeStep({ id: "c", tool: "computer_browser", input: { action: "type", targetId: "t", text: "sudo-pass\n" }, status: "ok" });
  expect(terminal.line).toBe("逐键输入（10 个字，不显示内容）");
  expect(JSON.stringify(terminal)).not.toContain("sudo-pass");
});

it("says what the browser's keys, wheel and uploads did", () => {
  const line = (input: Record<string, unknown>) => describeStep({ id: "x", tool: "computer_browser", input: { targetId: "t", ...input }, status: "ok" }).line;
  expect(line({ action: "hotkey", keys: "ctrl+c" })).toBe("组合键 ctrl+c");
  expect(line({ action: "scroll", x: 300, y: 420, dy: -3 })).toBe("在画面位置 (300, 420) 向上滚动 3 格");
  expect(line({ action: "drag", ref: "e12", toRef: "e15" })).toBe("从 e12 拖到 e15");
  expect(line({ action: "drag", x: 10, y: 20, toX: 300, toY: 20 })).toBe("从画面位置 (10, 20) 拖到 (300, 20)");
  expect(line({ action: "open", url: "https://example.com/" })).toBe("新开标签页 https://example.com/");
  expect(line({ action: "close" })).toBe("关闭标签页");
  expect(line({ action: "wait", ms: 3000 })).toBe("等待 3 秒");
  expect(line({ action: "wait", ms: 8000, text: "登录成功" })).toBe("等「登录成功」出现，最多 8 秒");
  expect(line({ action: "sequence", actions: [{ action: "click", ref: "e1" }] })).toBe("连续操作 1 步");
  expect(line({ action: "upload", ref: "e4", files: ["out/report.pdf", "a.png"] })).toBe("上传 out/report.pdf、a.png 到 e4");
});

it("sums each call up in one line: its command, its action, or what it was about", () => {
  const summary = (tool: string, input: unknown) => describeStep({ id: "a", tool, input, status: "ok" }).summary;
  expect(summary("computer_exec", { command: "cd /srv\nnpm install" })).toBe("cd /srv …");
  expect(summary("computer_browser", { action: "navigate", url: "https://example.com/" })).toBe("打开 https://example.com/");
  expect(summary("search_web", { maxResults: 5, query: "NapCat 二维码过期" })).toBe("NapCat 二维码过期");
  expect(summary("read_file", { path: "/srv/app/config.json" })).toBe("/srv/app/config.json");
  expect(summary("computer_exec", { command: "x".repeat(200) })).toBe(`${"x".repeat(160)}…`);
  expect(summary("computer_ui", { tool: "mouse_click", args: { xy: "300,420" } })).toBe("点击画面位置 (300,420)");
  expect(summary("computer_ui", { tool: "launch", args: { app: "dolphin" } })).toBe("启动 dolphin");
  expect(summary("task_report", {})).toBe("状态：");
});

it("heads a command with what it was for and keeps the command below", () => {
  const view = describeStep({
    id: "d",
    tool: "computer_exec",
    input: { description: "查看探测脚本的输出", command: "ssh -o ConnectTimeout=15 host 'tail -25 /tmp/probe.txt'" },
    status: "ok",
    output: { status: "succeeded", output: { exitCode: 0, stdout: "done" } },
  });
  expect(view).toMatchObject({
    summary: "查看探测脚本的输出",
    intent: "查看探测脚本的输出",
    command: "ssh -o ConnectTimeout=15 host 'tail -25 /tmp/probe.txt'",
  });
  const sandbox = describeStep({
    id: "e",
    tool: "bash",
    input: { description: "列出工作区文件", command: "ls -la" },
    status: "ok",
    output: { stdout: "a.txt", stderr: "", exitCode: 0 },
  });
  expect(sandbox).toMatchObject({
    label: "终端",
    summary: "列出工作区文件",
    command: "ls -la",
    meta: ["退出码 0"],
    outputs: [{ label: "输出", text: "a.txt" }],
  });
});

it("shows a plan update as how far the task is and its checklist", () => {
  const view = describeStep({
    id: "p",
    tool: "task_plan",
    input: {
      items: [
        { text: "登录后台", status: "done" },
        { text: "核对三处配置", status: "in_progress" },
        { text: "写结论", status: "pending" },
      ],
    },
    status: "ok",
    output: { ok: true },
  });
  expect(view).toEqual({
    label: "更新计划",
    summary: "1/3 步完成，正在：核对三处配置",
    line: "1/3 步完成，正在：核对三处配置",
    meta: [],
    outputs: [{ label: "计划", text: "✓ 登录后台\n→ 核对三处配置\n○ 写结论" }],
  });
});

it("names the main bot's coding session tools, and the coding CLIs' own tool calls as the console's steps", () => {
  expect(["coding_sessions", "coding_session_read", "coding_session_send"].map(stepLabel)).toEqual(["查看编程会话", "读取编程会话", "给编程会话发消息"]);
  expect(describeStep({ id: "c", tool: "edit_file", input: { path: "/work/app/a.ts" }, status: "ok" })).toMatchObject({
    label: "改文件",
    summary: "/work/app/a.ts",
  });
});

// User, 2026-12-25: a screenshot step showed no screenshot, a click nothing at all, and a look at a picture its address as JSON.
it("shows the picture a step took, made or looked at instead of its receipt", () => {
  const uri = "artifact://computer_browser/667f370a-806d-4092-84d6-29acdea8fd33";
  const markup = `<img src="${uri}"/>`;
  const step = (tool: string, input: unknown, output: unknown) => describeStep({ id: "a", tool, input, status: "ok", output });
  const page = JSON.stringify({ targetId: "t", url: "https://example.com/", title: "示例" });
  expect(
    step("computer_browser", { action: "screenshot" }, { status: "succeeded", text: page, width: 1280, height: 720, uri, sendMessageMarkup: markup }),
  ).toMatchObject({ summary: "截图", meta: ["页面：示例 · https://example.com/"], outputs: [], pictures: [{ uri, width: 1280, height: 720 }] });
  // The screen after a click, with where it hit.
  const clicked = { status: "succeeded", text: page, width: 1280, height: 720, picture: { uri, points: [{ x: 430, y: 246 }] } };
  expect(step("computer_browser", { action: "click_at", x: 430, y: 246 }, clicked).pictures).toEqual([
    { uri, width: 1280, height: 720, points: [{ x: 430, y: 246 }] },
  ]);
  const looked = step("read", { uri }, { uri, filename: "screenshot.jpg", mediaType: "image/jpeg", text: "[图片资源]", imageMode: "native" });
  expect(looked).toEqual({ label: "查看", summary: "截图", line: "截图", meta: [], outputs: [], pictures: [{ uri }] });
  expect(step("generate_image", { prompt: "猫" }, { ok: true, images: [{ uri, mediaType: "image/png", width: 8, height: 6 }] })).toMatchObject({
    summary: "猫",
    outputs: [],
    pictures: [{ uri, width: 8, height: 6 }],
  });
  // A web address is no picture the console keeps.
  expect(step("read", { uri: "https://example.com/a.png" }, { uri: "https://example.com/a.png", mediaType: "image/png", text: "x" }).pictures).toBeUndefined();
  expect(pictureUrl("task-1", { uri })).toBe(`/yesimbot/api/v1/tasks/picture?id=task-1&uri=${encodeURIComponent(uri)}`);
});

it("lays a result out field by field instead of as JSON", () => {
  const view = describeStep({
    id: "a",
    tool: "task_history",
    input: { query: "续期", limit: 5 },
    status: "ok",
    output: { total: 1, tasks: [{ id: "t1", result: "第一行\n第二行", artifacts: [] }], next: null },
  });
  expect(view).toMatchObject({ label: "查以前的任务", summary: "续期", input: "query: 续期\nlimit: 5" });
  expect(view.outputs).toEqual([{ label: "结果", text: "total: 1\ntasks:\n  - id: t1\n    result:\n      第一行\n      第二行", error: false }]);
});

it("names every built-in tool in Chinese", () => {
  expect(builtinToolDeclarations().filter(({ name }) => stepLabel(name) === name)).toEqual([]);
});
