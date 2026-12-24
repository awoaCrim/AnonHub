import { expect, it } from "vitest";

import { duration, recentSteps, shortWords, stepSummary, workSteps } from "../src/tasks/progress.js";
import { toolResult, type WorkStep } from "../src/tasks/steps.js";

const step = (extra: Partial<WorkStep>): WorkStep => ({ id: "1", tool: "computer_exec", input: {}, status: "ok", at: 1000, endedAt: 4000, ...extra });

it("tells a step by what it was for, how it ended and how long it took", () => {
  const command = "docker logs app --since 1h | grep -E 'error|warn'";
  expect(stepSummary(step({ input: { description: "查看服务日志", command } }), 0)).toBe("查看服务日志：完成，3 秒");
  expect(
    stepSummary(
      step({
        input: { description: "安装依赖", command },
        status: "failed",
        output: { status: "failed", output: { exitCode: 127, stderr: "x".repeat(5000) } },
      }),
      0,
    ),
  ).toBe("安装依赖：失败，退出码 127，3 秒");
  expect(
    stepSummary(step({ tool: "read_file", input: { path: "notes/a.md" }, status: "failed", output: { ok: false, error: { code: "not_found" } } }), 0),
  ).toBe("read_file notes/a.md：失败，not_found，3 秒");
  expect(stepSummary(step({ status: "failed", input: { description: "连服务器" }, output: "connect ECONNREFUSED ".repeat(200) }), 0)).toBe(
    "连服务器：失败，3 秒",
  );
  expect(stepSummary(step({ input: { description: "重启服务" }, status: "running", endedAt: undefined }), 181_000)).toBe("重启服务：进行中，已 3 分钟");
  expect(stepSummary(step({ input: { description: "重启服务" }, status: "unknown", endedAt: undefined }), 0)).toBe("重启服务：结果未知");
});

it("names a file by the end of its path, and takes a task still running for no failure", () => {
  expect(stepSummary(step({ tool: "write_file", input: { path: `/home/demo/${"deep/".repeat(30)}notes/plan.md` } }), 0)).toBe(
    "write_file notes/plan.md：完成，3 秒",
  );
  expect(toolResult({ type: "json", value: { id: "x", status: "running" } }).failed).toBe(false);
  expect(toolResult({ type: "json", value: { status: "failed" } }).failed).toBe(true);
});

it("carries no output, no typed text, no long parameter and no secret", () => {
  expect(stepSummary(step({ tool: "computer_browser", input: { action: "fill", ref: "e3", text: "typed words" } }), 0)).toBe(
    "computer_browser fill：完成，3 秒",
  );
  const long = stepSummary(step({ tool: "bash", input: { command: `TOKEN=abcdef123456 ${"run ".repeat(500)}` }, output: { stdout: "y".repeat(5000) } }), 0);
  expect(long.length).toBeLessThan(90);
  expect(long).not.toContain("abcdef123456");
  expect(shortWords("字".repeat(5000)).length).toBe(201);
  const steps = Array.from({ length: 30 }, (_, index) =>
    step({ id: String(index), input: { description: "很长的目的".repeat(50), command: "z".repeat(4000) }, output: "o".repeat(4000) }),
  );
  expect(recentSteps(steps, 0)).toHaveLength(8);
  expect(JSON.stringify(recentSteps(steps, 0)).length).toBeLessThan(800);
});

it("counts the work of this run only", () => {
  const steps = [step({ at: 10 }), step({ at: 2000 }), step({ at: 2001, tool: "task_plan" }), step({ at: 2002, tool: "task_report" })];
  expect(workSteps(steps, 1000)).toEqual([steps[1]]);
});

it("words a duration", () => {
  expect([200, 59_000, 60_000, 3_600_000, 5_400_000].map(duration)).toEqual(["不到 1 秒", "59 秒", "1 分钟", "1 小时", "1 小时 30 分钟"]);
});
