import { expect, it } from "vitest";

import { describeStep, stepLabel } from "../web/src/lib/work-steps";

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
      action: "sequence",
      steps: [
        { action: "type_text", text: "secret-pass" },
        { action: "click", ref: "b1" },
      ],
    },
    status: "ok",
    output: { ok: true },
  });
  expect(desktop.input).toContain("（11 个字，不显示）");
  expect(JSON.stringify(desktop)).not.toContain("secret-pass");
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
  expect(line({ action: "upload", ref: "e4", files: ["out/report.pdf", "a.png"] })).toBe("上传 out/report.pdf、a.png 到 e4");
});

it("sums each call up in one line: its command, its action, or what it was about", () => {
  const summary = (tool: string, input: unknown) => describeStep({ id: "a", tool, input, status: "ok" }).summary;
  expect(summary("computer_exec", { command: "cd /srv\nnpm install" })).toBe("cd /srv …");
  expect(summary("computer_browser", { action: "navigate", url: "https://example.com/" })).toBe("打开 https://example.com/");
  expect(summary("search_web", { maxResults: 5, query: "NapCat 二维码过期" })).toBe("NapCat 二维码过期");
  expect(summary("read_file", { path: "/srv/app/config.json" })).toBe("/srv/app/config.json");
  expect(summary("computer_exec", { command: "x".repeat(200) })).toBe(`${"x".repeat(160)}…`);
  expect(summary("computer_ui", { action: "type_text", text: "secret-pass" })).toBe("type_text");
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
