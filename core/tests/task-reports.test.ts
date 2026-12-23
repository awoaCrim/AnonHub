import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { jsonSchema, type AgentPlugin } from "@yesimbot/agent-runtime";
import { APICallError } from "ai";
import { convertArrayToReadableStream } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";

import { Instructions } from "../src/agents/instructions.js";
import { compactionSettings } from "../src/tasks/compaction.js";
import { TASK_ERRORS, taskError } from "../src/tasks/errors.js";
import { rejectedTaskReportDraft, taskFailureReason, workerTurnFailed } from "../src/tasks/failure.js";
import { DEFAULT_TASK_LIMITS, type TaskLimits } from "../src/tasks/limits.js";
import { modelStates, Tasks, type TaskHost } from "../src/tasks/manager.js";
import { taskDelegation } from "../src/tasks/store.js";
import { MockLanguageModelV3 } from "./helpers/code-mode.js";
import { waitForTask } from "./helpers/wait.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function fixture(prepare: TaskHost["prepare"], limits?: Partial<TaskLimits>, host?: Partial<TaskHost>) {
  const path = await mkdtemp(join(tmpdir(), "yib-task-report-"));
  directories.push(path);
  const diagnostic = vi.fn(),
    toolFailed = vi.fn();
  const manager = new Tasks(path, {
    prepare,
    notify: async () => "delivered",
    diagnostic,
    toolFailed,
    modelRetries: () => 0,
    changed() {},
    ...(limits ? { limits: { ...DEFAULT_TASK_LIMITS, ...limits } } : {}),
    ...host,
  });
  await manager.start();
  return { path, diagnostic, toolFailed, manager };
}

function toolStream(name: string, input: unknown, id: string) {
  return {
    stream: convertArrayToReadableStream([
      { type: "stream-start" as const, warnings: [] },
      { type: "tool-call" as const, toolCallId: id, toolName: name, input: JSON.stringify(input) },
      {
        type: "finish" as const,
        finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
      },
    ]),
  };
}

function textStream(text: string) {
  return {
    stream: convertArrayToReadableStream([
      { type: "stream-start" as const, warnings: [] },
      { type: "text-start" as const, id: "t" },
      { type: "text-delta" as const, id: "t", delta: text },
      { type: "text-end" as const, id: "t" },
      { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } },
    ]),
  };
}

function providerError() {
  return new APICallError({
    message: "SECRET_PROVIDER_BODY key=sk-private-provider-value",
    url: "https://private.invalid/v1",
    statusCode: 401,
    responseBody: "SECRET_PROVIDER_BODY",
    requestBodyValues: { secret: "PRIVATE_REQUEST" },
    isRetryable: false,
  });
}

it("rejects malformed report values and oversize fields as correctable local errors before accepting a valid report", async () => {
  // pi coerces loosely typed arguments: a number becomes the string a field asks for, one value a one-item list.
  const bad: Array<{ input: unknown; code: string }> = [
    { input: null, code: "task_report_input_invalid" },
    { input: [], code: "task_report_input_invalid" },
    { input: { status: "not-a-status", result: "local report only" }, code: "task_report_status_invalid" },
    { input: { status: 12, result: "local report only" }, code: "task_report_status_invalid" },
    { input: { status: "failed", result: " " }, code: "task_report_result_invalid" },
    { input: { status: "failed", result: "x".repeat(30_001) }, code: "task_report_result_invalid" },
    { input: { status: "waiting", result: "draft", handoff: "x".repeat(2001) }, code: "task_report_handoff_invalid" },
    { input: { status: "failed", result: "draft", artifacts: Array.from({ length: 31 }, () => "asset://location") }, code: "task_report_artifacts_invalid" },
    { input: { status: "failed", result: "draft", artifacts: ["x".repeat(2049)] }, code: "task_report_artifacts_invalid" },
    { input: { status: "failed", result: "draft", extra: true }, code: "task_report_fields_invalid" },
  ];
  let requests = 0;
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      if (requests > 0) {
        const previous = bad[requests - 1]!;
        const prompt = JSON.stringify(options.prompt);
        // A value that breaks the report's schema is refused by pi, naming the field; one that fits it, by the report.
        if (/Validation failed for tool|参数不是 JSON 对象/.test(prompt)) expect(prompt).toContain("task_report");
        else {
          expect(prompt).toContain(previous.code);
          expect(prompt).toContain("not_started");
        }
        expect(prompt).not.toContain("execution_unknown");
      }
      const candidate = bad[requests++];
      const input = candidate ? candidate.input : { status: "succeeded", result: "corrected report", artifacts: ["asset://existing-resource"] };
      return toolStream("task_report", input, "report-value-" + requests);
    },
  });
  const { manager, diagnostic } = await fixture(async () => ({ config: { model } }));
  try {
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "report actual result", "report-values");
    await waitForTask(async () => expect((await manager.store.get(task.id))?.notification).toBe("delivered"));
    expect(await manager.store.get(task.id)).toMatchObject({ status: "succeeded", result: "corrected report", artifacts: ["asset://existing-resource"] });
    expect(requests).toBe(bad.length + 1);
    expect(diagnostic).not.toHaveBeenCalled();
  } finally {
    await manager.stop();
  }
});

// Responses task a8b5688a, 2026-12-14: shown handoff as a required non-empty string, the worker sent "," "无" and " "
// with a succeeded report and was refused nine times. An empty handoff is no handoff.
it.each([null, "", "  "])("accepts a succeeded report whose handoff is %j as one without a handoff", async (handoff) => {
  let requests = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => toolStream("task_report", { status: "succeeded", result: "整理完成", handoff }, "report-" + ++requests),
  });
  const { manager, diagnostic } = await fixture(async () => ({ config: { model } }));
  try {
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "summarize", "empty-handoff");
    await waitForTask(async () => expect((await manager.store.get(task.id))?.notification).toBe("delivered"));
    const record = (await manager.store.get(task.id))!;
    expect(record).toMatchObject({ status: "succeeded", result: "整理完成" });
    expect(record.handoff).toBeUndefined();
    expect(requests).toBe(1);
    expect(diagnostic).not.toHaveBeenCalled();
  } finally {
    await manager.stop();
  }
});

// Production, 2026-12: 33 finished reports carried a real handoff and were refused, costing each worker a turn.
it("keeps a finished report's handoff as part of its result instead of refusing it", async () => {
  let requests = 0;
  const result = "渲染器已返回 renderer_unavailable，未生成图片；未发送消息。";
  const model = new MockLanguageModelV3({
    doStream: async () => toolStream("task_report", { status: "failed", result, handoff: "请检查后台服务" }, "report-" + ++requests),
  });
  const { manager, diagnostic } = await fixture(async () => ({ config: { model } }));
  try {
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "render HTML", "report");
    await waitForTask(async () => expect((await manager.store.get(task.id))?.notification).toBe("delivered"));
    const record = (await manager.store.get(task.id))!;
    expect(record).toMatchObject({ status: "failed", result: `${result}\n\n需要用户处理：请检查后台服务` });
    expect(record.handoff).toBeUndefined();
    expect(requests).toBe(1);
    expect(diagnostic).not.toHaveBeenCalled();
  } finally {
    await manager.stop();
  }
});

// Preview task ac39c981, 2026-11-15: one error inside task_report counted as an operation of unknown outcome, so the
// task ended as unknown and its report was lost.
it("lets the worker report again when task_report itself fails once, without an unknown outcome", async () => {
  let requests = 0,
    failures = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => toolStream("task_report", { status: "succeeded", result: "检查完成" }, "report-" + ++requests),
  });
  const flaky: AgentPlugin = {
    name: "test.flaky-report",
    filterTools: (tools) =>
      tools.map((tool) =>
        tool.name !== "task_report"
          ? tool
          : {
              ...tool,
              execute: (input, context) => {
                if (!failures++) throw new Error("report_store_busy");
                return tool.execute(input, context);
              },
            },
      ),
  };
  const { manager, toolFailed } = await fixture(async () => ({ config: { model, plugins: [flaky] } }));
  try {
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "computer", "check", "flaky-report");
    await waitForTask(async () => expect((await manager.store.get(task.id))?.notification).toBe("delivered"));
    expect(await manager.store.get(task.id)).toMatchObject({ status: "succeeded", result: "检查完成" });
    expect(requests).toBe(2);
    expect(toolFailed).toHaveBeenCalledWith(task.id, "task_report", "report_store_busy");
  } finally {
    await manager.stop();
  }
});

it("keeps an unaccepted report as an unverified draft when the correction request fails", async () => {
  let requests = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => {
      if (++requests > 1) throw providerError();
      return toolStream(
        "task_report",
        { status: "failed", result: "已完成文件读取，未能渲染。token=PRIVATE_TOKEN\n" + "未完成部分。".repeat(1000), extra: "查看内部错误" },
        "bad-report",
      );
    },
  });
  const { manager } = await fixture(async () => ({ config: { model } }));
  try {
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "render HTML", "draft");
    await waitForTask(async () => expect((await manager.store.get(task.id))?.notification).toBe("delivered"));
    const record = (await manager.store.get(task.id))!;
    expect(record.status).toBe("failed");
    expect(record.result).toContain("模型认证失败");
    expect(record.result).toContain("task_report_input_invalid");
    expect(record.result).toContain("内容未验证");
    expect(record.result).toContain("已完成文件读取，未能渲染");
    expect(record.result).toContain("未完成部分。".repeat(1000));
    expect(record.result).toContain("模型服务的说明：SECRET_PROVIDER_BODY");
    expect(record.result).not.toMatch(/PRIVATE_TOKEN|PRIVATE_REQUEST/);
    expect(record.handoff).toBeUndefined();
    expect(requests).toBe(2);
  } finally {
    await manager.stop();
  }
});

it("keeps unknown external effects unknown when a subsequent model request fails, without replaying the operation", async () => {
  let requests = 0;
  const execute = vi.fn(async () => {
    throw new Error("PRIVATE_OPERATION_ERROR");
  });
  const model = new MockLanguageModelV3({
    doStream: async () => {
      if (++requests > 1) throw providerError();
      return toolStream("computer_exec", {}, "external-operation");
    },
  });
  const { manager } = await fixture(async () => ({
    config: { model, tools: [{ name: "computer_exec", inputSchema: jsonSchema({ type: "object", properties: {} }), execute }] },
  }));
  try {
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "computer", "execute once", "unknown");
    await waitForTask(async () => expect((await manager.store.get(task.id))?.notification).toBe("delivered"));
    const record = (await manager.store.get(task.id))!;
    expect(record.status).toBe("unknown");
    expect(record.result).toContain("结果未确认");
    expect(record.result).toContain("模型认证失败");
    expect(record.result).toContain("模型服务的说明：SECRET_PROVIDER_BODY");
    expect(record.result).not.toMatch(/PRIVATE_OPERATION_ERROR|PRIVATE_REQUEST/);
    expect(record.handoff).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(requests).toBe(2);
  } finally {
    await manager.stop();
  }
});

it("reports known setup failures with a safe code and keeps arbitrary exception text private", async () => {
  const { manager, diagnostic } = await fixture(async (record) => {
    throw record.key === "known" ? taskError(TASK_ERRORS.task_bot_unavailable) : new Error("PRIVATE_REQUEST token=sk-provider-secret");
  });
  try {
    const known = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "render", "known");
    const unknown = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "render", "private");
    await waitForTask(async () => expect((await manager.store.get(unknown.id))?.notification).toBe("delivered"));
    expect((await manager.store.get(known.id))?.result).toContain("task_bot_unavailable");
    expect((await manager.store.get(known.id))?.result).toContain("机器人当前不可用");
    expect((await manager.store.get(unknown.id))?.result).toContain("worker_failed");
    expect((await manager.store.get(unknown.id))?.result).not.toMatch(/PRIVATE_REQUEST|sk-provider-secret/);
    expect(diagnostic).toHaveBeenCalledTimes(2);
  } finally {
    await manager.stop();
  }
});

function requestText(options: { prompt: unknown }) {
  return JSON.stringify((options.prompt as { role: string }[]).filter((message) => message.role !== "system"));
}

// User, 2026-12-08: a background bot's session is compacted the traditional way, not checkpointed by the worker.
it("compacts a worker's session near its window with its own model and carries on with the summary and the latest step", async () => {
  const requests: string[] = [];
  const probe = {
    name: "probe",
    description: "probe",
    executionKind: "content",
    inputSchema: jsonSchema({ type: "object" }),
    execute: async () => "探到的结果",
  };
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      requests.push(requestText(options));
      if (!options.tools?.length) return textStream("【交接】已经探过一次，还差核对。\n【经验】探针要先登录才能用。");
      if (requests.length === 1) {
        // The provider counts this request as all but the reserve of the default 200K window.
        const stream = toolStream("probe", {}, "probe-1");
        return {
          stream: stream.stream.pipeThrough(
            new TransformStream({
              transform: (part, controller) =>
                controller.enqueue(part.type === "finish" ? { ...part, usage: { inputTokens: { total: 170000 }, outputTokens: { total: 1 } } } : part),
            }),
          ),
        };
      }
      return toolStream("task_report", { status: "succeeded", result: "核对完了。" }, "report-1");
    },
  });
  const root = await mkdtemp(join(tmpdir(), "yib-task-compaction-"));
  directories.push(root);
  const instructions = new Instructions({ path: () => join(root, "AGENTS.md") }, () => () => {});
  const manager = new Tasks(join(root, "tasks"), {
    // The history is tiny beside the usage the provider reports: with no share of the window kept, only the last whole step stays.
    prepare: async () => ({ compaction: compactionSettings({ recentPercent: 0 }), config: { model, tools: [probe as never] } }),
    notify: async () => "delivered",
    diagnostic: vi.fn(),
    toolFailed: vi.fn(),
    changed() {},
    instructions,
  });
  await manager.start();
  try {
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "探一下再核对", "compaction");
    await waitForTask(async () => expect((await manager.store.get(task.id))?.status).toBe("succeeded"));
    expect(requests).toHaveLength(3);
    // The summary request: the older history, no tools.
    expect(requests[1]).toContain("较早的经过");
    expect(requests[1]).toContain("探一下再核对");
    // The next step: the summary, then the latest step kept whole.
    expect(requests[2]).toContain("已经探过一次，还差核对。");
    expect(requests[2]).toContain("探到的结果");
    const record = (await manager.store.get(task.id))!;
    // The next run builds its prompt afresh, with the lessons the summary rewrote.
    expect(record.prefix).toBeUndefined();
    expect(await readFile(join(root, "AGENTS.md"), "utf8")).toContain("探针要先登录才能用。");
  } finally {
    await manager.stop();
  }
});

it("saves what a worker learns as soon as it writes it, as the main bot's lessons for a task of no other bot", async () => {
  const systems: string[] = [];
  let step = 0;
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      systems.push(JSON.stringify((options.prompt as { role: string; content: unknown }[]).filter((message) => message.role === "system")));
      step++;
      if (step === 1) return toolStream("task_lessons", { text: "探针要先登录才能用。" }, "lessons-1");
      return toolStream("task_report", { status: "succeeded", result: "核对完了。" }, "report-" + step);
    },
  });
  const root = await mkdtemp(join(tmpdir(), "yib-task-lessons-"));
  directories.push(root);
  // The main bot without a character: its AGENTS.md in the data root.
  const instructions = new Instructions({ path: () => join(root, "AGENTS.md") }, () => () => {});
  await instructions.write("先查再改");
  const manager = new Tasks(join(root, "tasks"), {
    prepare: async () => ({ config: { model, tools: [] } }),
    notify: async () => "delivered",
    diagnostic: vi.fn(),
    toolFailed: vi.fn(),
    changed() {},
    instructions,
  });
  await manager.start();
  try {
    const first = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "探一下再核对", "lessons");
    await waitForTask(async () => expect((await manager.store.get(first.id))?.status).toBe("succeeded"));
    // On disk at once, as the 经验 section of the main bot's AGENTS.md; the prompt of the task that wrote it stays as it was.
    expect(await readFile(join(root, "AGENTS.md"), "utf8")).toBe("先查再改\n\n## 经验\n\n探针要先登录才能用。\n");
    expect(systems[1]).not.toContain("探针要先登录才能用。");
    // The next task of no bot starts with them.
    const second = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "再探一次", "again");
    await waitForTask(async () => expect((await manager.store.get(second.id))?.status).toBe("succeeded"));
    expect(systems.at(-1)).toContain("探针要先登录才能用。");
  } finally {
    await manager.stop();
  }
});

it("keeps a session's prompt from run to run, and its delegation beside later work", async () => {
  const requests: string[] = [];
  const systems: string[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      requests.push(requestText(options));
      systems.push(JSON.stringify(options.prompt.filter((message) => message.role === "system")));
      return toolStream(
        "task_report",
        { status: "succeeded", result: requests.length === 1 ? "第一件事办完了。" : "第二件事也办完了。" },
        `report-${requests.length}`,
      );
    },
  });
  const { manager } = await fixture(async () => ({ config: { model } }));
  try {
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "第一件事", "pinned");
    await waitForTask(async () => expect((await manager.store.get(task.id))?.notification).toBe("delivered"));
    const prefix = (await manager.store.get(task.id))!.prefix;
    expect(prefix).toBeTruthy();
    await manager.update(task.id, "第二件事", "channel");
    await waitForTask(async () => expect((await manager.store.get(task.id))?.result).toBe("第二件事也办完了。"));
    expect((await manager.store.get(task.id))!.prefix).toBe(prefix);
    expect(systems[1]).toBe(systems[0]);
    expect(await manager.store.get(task.id)).toMatchObject({ instruction: "第一件事", updates: ["后续：第二件事"] });
    expect(taskDelegation((await manager.store.get(task.id))!)).toBe("后续：第二件事");
    expect(taskDelegation({ instruction: "第一件事", updates: ["用户补充：带上图"] })).toBe("第一件事\n\n用户补充：带上图");
    expect(requests[1]).toContain("第一件事办完了。");
    expect(requests[1]).toContain("主对话的新要求：第二件事");
  } finally {
    await manager.stop();
  }
});

it("waits out a passing outage of the model service, longer each time, and carries on in the same session", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const requests: string[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      requests.push(requestText(options));
      if (requests.length <= 2)
        throw new APICallError({ message: "down", url: "https://model.invalid/v1", statusCode: 503, requestBodyValues: {}, isRetryable: false });
      return toolStream("task_report", { status: "succeeded", result: "恢复后做完了。" }, `report-${requests.length}`);
    },
  });
  const outage = vi.fn();
  const { manager } = await fixture(async () => ({ config: { model } }), undefined, { outage });
  try {
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "整理资料", "outage");
    await waitForTask(() => expect(requests).toHaveLength(1));
    expect((await manager.store.get(task.id))?.status).toBe("running");
    // The main conversation hears of the first wait at once, with what the service said, and only once a run.
    await waitForTask(() => expect(outage).toHaveBeenCalledTimes(1));
    expect(outage.mock.calls[0]?.[0]).toMatchObject({ id: task.id, status: "running" });
    expect(outage.mock.calls[0]?.[1]).toBe("模型服务暂时不可用。 [unavailable:503] 模型服务的说明：down");
    expect(outage.mock.calls[0]?.[2]).toBe(DEFAULT_TASK_LIMITS.outageMinutes);
    // The row carries the failure while the run waits, for the main bot choosing a model.
    await waitForTask(async () => expect((await manager.store.get(task.id))?.modelFailure).toMatchObject({ kind: "unavailable", status: 503 }));
    // The first wait is 30 s, the next twice that.
    await vi.advanceTimersByTimeAsync(30_000);
    await waitForTask(() => expect(requests).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(59_000);
    expect(requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await waitForTask(async () => expect((await manager.store.get(task.id))?.status).toBe("succeeded"));
    expect(requests[2]).toContain("模型服务刚才中断了一次");
    expect(requests[2]).toContain("整理资料");
    expect(outage).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    await manager.stop();
  }
});

it("waits out answers the model service ends empty instead of ending the task without a report", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const requests: string[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      requests.push(requestText(options));
      if (requests.length <= 3)
        return {
          stream: convertArrayToReadableStream([
            { type: "stream-start" as const, warnings: [] },
            {
              type: "finish" as const,
              finishReason: { unified: "stop" as const, raw: "stop" },
              usage: { inputTokens: { total: 1 }, outputTokens: { total: 0 } },
            },
          ]),
        };
      return toolStream("task_report", { status: "succeeded", result: "恢复后做完了。" }, `report-${requests.length}`);
    },
  });
  const { manager } = await fixture(async () => ({ config: { model } }));
  try {
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "整理资料", "empty");
    await waitForTask(() => expect(requests).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(30_000);
    await waitForTask(() => expect(requests).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(60_000);
    await waitForTask(() => expect(requests).toHaveLength(3));
    expect((await manager.store.get(task.id))?.status).toBe("running");
    await vi.advanceTimersByTimeAsync(120_000);
    await waitForTask(async () => expect((await manager.store.get(task.id))?.status).toBe("succeeded"));
    expect(requests[1]).toContain("模型服务刚才中断了一次");
    expect(requests.join("\n")).not.toContain("你还没有调用 task_report");
  } finally {
    vi.useRealTimers();
    await manager.stop();
  }
});

// Production 2026-12-23: a changed model reached no running task, so each was cancelled and started again by hand.
it("goes on with another model in the same session once the main bot switches the one it waits for", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const requests: { model: string; text: string }[] = [];
  const down = (name: string) =>
    new MockLanguageModelV3({
      doStream: async (options) => {
        requests.push({ model: name, text: requestText(options) });
        throw new APICallError({ message: "down", url: "https://model.invalid/v1", statusCode: 503, requestBodyValues: {}, isRetryable: false });
      },
    });
  const works = new MockLanguageModelV3({
    doStream: async (options) => {
      requests.push({ model: "p:b", text: requestText(options) });
      return toolStream("task_report", { status: "succeeded", result: "换模型后做完了。", notify: false }, "report");
    },
  });
  const models: Record<string, MockLanguageModelV3> = { "p:a": down("p:a"), "p:b": works };
  const { manager } = await fixture(async (record) => ({ modelRef: record.modelRef, config: { model: models[record.modelRef!]! } }), undefined, {
    modelChoices: () => ["p:a", "p:b"],
  });
  try {
    await manager.saveAgent("资料", { duty: "整理", model: "p:a" });
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "schedule", "整理资料", "switch", [], { agent: "资料" });
    await waitForTask(async () => expect((await manager.store.get(task.id))?.modelFailure).toMatchObject({ status: 503 }));
    await expect(manager.switchModel("p:a", "p:gone")).rejects.toMatchObject({ code: "task_model_not_allowed" });
    // No timer moves: the wait for the old model ends at once.
    expect(await manager.switchModel("p:a", "p:b")).toEqual({ bots: ["资料"], tasks: [task.id] });
    await waitForTask(async () => expect((await manager.store.get(task.id))?.status).toBe("succeeded"));
    expect(requests.map((request) => request.model)).toEqual(["p:a", "p:b"]);
    expect(requests[1]!.text).toContain("整理资料");
    expect(requests[1]!.text).toContain("已换成现在这个模型");
    const row = (await manager.store.get(task.id))!;
    expect(row).toMatchObject({ modelRef: "p:b", leftModels: [{ model: "p:a", failure: { kind: "unavailable", status: 503 } }] });
    expect(row).not.toHaveProperty("nextModel");
    expect(row).not.toHaveProperty("modelFailure");
    expect((await manager.agents.get("资料"))?.model).toBe("p:b");
    // The model that failed it is still known for it, the other for having answered.
    const [a, b] = modelStates(await manager.store.list(), ["p:a", "p:b"], { now: () => Date.now() });
    expect(a).toHaveProperty("failedAt");
    expect(b).toHaveProperty("workedAt");
    expect(b).not.toHaveProperty("failedAt");
  } finally {
    vi.useRealTimers();
    await manager.stop();
  }
});

it("lets a run finish on the model that still answers it, and moves it when that model's quota runs out", async () => {
  const requests: string[] = [];
  let quota = false;
  let release = () => {};
  const models: Record<string, MockLanguageModelV3> = {
    "p:a": new MockLanguageModelV3({
      doStream: async () => {
        requests.push("p:a");
        await new Promise<void>((resolve) => (release = resolve));
        if (quota)
          throw new APICallError({
            message: "insufficient_quota",
            url: "https://model.invalid/v1",
            statusCode: 402,
            requestBodyValues: {},
            isRetryable: false,
          });
        return toolStream("task_report", { status: "succeeded", result: "做完了。" }, "report-a");
      },
    }),
    "p:b": new MockLanguageModelV3({
      doStream: async () => {
        requests.push("p:b");
        return toolStream("task_report", { status: "succeeded", result: "做完了。" }, "report-b");
      },
    }),
  };
  const { manager } = await fixture(async (record) => ({ modelRef: record.modelRef, config: { model: models[record.modelRef!]! } }), undefined, {
    modelChoices: () => ["p:a", "p:b"],
  });
  const origin = { channel: "channel", session: "s.jsonl" };
  try {
    const first = await manager.create(origin, "task", "第一件", "first");
    await waitForTask(() => expect(requests).toEqual(["p:a"]));
    await manager.switchModel("p:a", "p:b");
    release();
    await waitForTask(async () => expect((await manager.store.get(first.id))?.status).toBe("succeeded"));
    expect(requests).toEqual(["p:a"]);
    // It answered on the model it ran on, which is what its record says.
    expect(await manager.store.get(first.id)).toMatchObject({ modelRef: "p:a" });
    expect(await manager.store.get(first.id)).not.toHaveProperty("nextModel");
    quota = true;
    const second = await manager.create(origin, "task", "第二件", "second");
    await waitForTask(() => expect(requests).toEqual(["p:a", "p:a"]));
    await manager.switchModel("p:a", "p:b");
    release();
    await waitForTask(async () => expect((await manager.store.get(second.id))?.status).toBe("succeeded"));
    expect(requests).toEqual(["p:a", "p:a", "p:b"]);
  } finally {
    release();
    await manager.stop();
  }
});

// Preview task 7a9c7539, 2026-12-20: a service dropping every other turn made each step wait twice as long as the last.
it("carries on at once after a dropped turn when the model answered before it in the same run", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const requests: string[] = [];
  const empty = () => ({
    stream: convertArrayToReadableStream([
      { type: "stream-start" as const, warnings: [] },
      { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 0 } } },
    ]),
  });
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      requests.push(requestText(options));
      // A plan, then nothing; again a plan, then nothing; then the report.
      if (requests.length === 1 || requests.length === 3)
        return toolStream("task_plan", { steps: [{ step: "整理", status: "in_progress" }] }, `plan-${requests.length}`);
      if (requests.length === 2 || requests.length === 4) return empty();
      return toolStream("task_report", { status: "succeeded", result: "做完了。" }, `report-${requests.length}`);
    },
  });
  const { manager } = await fixture(async () => ({ config: { model } }));
  try {
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "整理资料", "dropped");
    await waitForTask(async () => expect((await manager.store.get(task.id))?.status).toBe("succeeded"));
    expect(requests).toHaveLength(5);
    expect(requests[2]).toContain("模型服务刚才中断了一次");
  } finally {
    vi.useRealTimers();
    await manager.stop();
  }
});

it("fails a task the model service has kept waiting longer than its outage limit without a step", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const requests: string[] = [];
  const model = new MockLanguageModelV3({
    doStream: async (options) => {
      requests.push(requestText(options));
      throw new APICallError({ message: "down", url: "https://model.invalid/v1", statusCode: 503, requestBodyValues: {}, isRetryable: false });
    },
  });
  // One minute: a wait of 30 s fits, the next 60 s would not.
  const { manager } = await fixture(async () => ({ config: { model } }), { outageMinutes: 1 });
  try {
    const task = await manager.create({ channel: "channel", session: "s.jsonl" }, "content", "整理资料", "outage-limit");
    await waitForTask(() => expect(requests).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(30_000);
    await waitForTask(async () => expect((await manager.store.get(task.id))?.status).toBe("failed"));
    expect(requests).toHaveLength(2);
  } finally {
    vi.useRealTimers();
    await manager.stop();
  }
});

it("uses typed model failure metadata and diagnostic IDs instead of arbitrary diagnostic prose", () => {
  const reason = taskFailureReason(
    workerTurnFailed(
      { name: "ModelRequestError", message: "PRIVATE_MESSAGE", cause: "PRIVATE_CAUSE", modelFailure: "context_limit", status: 413 },
      "diagnostic-123",
    ),
  );
  expect(reason).toContain("模型上下文超出限制");
  expect(reason).toContain("context_limit:413");
  expect(reason).toContain("diagnostic-123");
  expect(reason).not.toMatch(/PRIVATE_MESSAGE|PRIVATE_CAUSE/);
  expect(rejectedTaskReportDraft("已读取输入，未渲染。 https://user:password@example.test/path?token=secret#private Authorization: Bearer abcdefgh")).toBe(
    "已读取输入，未渲染。 https://example.test/path Authorization: [redacted]",
  );
  const long = rejectedTaskReportDraft(`开头。${"过程。".repeat(1000)}结论：已完成。`);
  expect(long.startsWith("开头。")).toBe(true);
  expect(long.endsWith("结论：已完成。")).toBe(true);
  expect(long).toBe(`开头。${"过程。".repeat(1000)}结论：已完成。`);
});
