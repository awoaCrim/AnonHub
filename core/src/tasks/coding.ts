import { codingScript, parseObject, type CodingCli, type ScriptArgs } from "@yesimbot/coding-cli";
import { contentHash, newId } from "@yesimbot/foundation";

import { formatCompactTimestamp } from "../conversations/compact.js";
import { CLI_NAMES, followJob, scriptCommand, type ComputerShell, type ExecutorStream } from "./executor.js";
import type { TaskStatus } from "./store.js";

const STATES: Record<string, string> = { running: "运行中", terminal: "开在主人的终端里", idle: "后台空闲", asking: "在等主人回答", closed: "已关闭" };

type Json = Record<string, unknown>;

/** The session a coding task sends into or watches. `project` is empty when the session is continued and its directory is read from its record. */
export interface CodingTarget {
  cli: CodingCli;
  project: string;
  /** The CLI's own session ID; absent while a new session has not started. */
  session?: string;
  deviceId: string;
  name?: string;
  /** What is sent; absent: the turn only is watched. */
  message?: string;
}

/** Whether two tasks send into the same session; one that only watches sends nothing. */
export function sameSession(a: CodingTarget | undefined, b: CodingTarget | undefined): boolean {
  return !!a?.message && !!b?.message && !!a.session && a.session === b.session && a.cli === b.cli && a.deviceId === b.deviceId;
}

/** Starts the script on the computer as a background job and returns the job's ID. */
export async function startScript(shell: ComputerShell, args: ScriptArgs): Promise<string> {
  const source = codingScript();
  // Named by its content: a computer that has this version keeps it, and another version never runs in its place.
  const script = `yesimbot-coding-${contentHash(source).slice(0, 12)}.mjs`;
  if (!(await shell.has(script))) await shell.write(script, source);
  const argsFile = `yesimbot-coding-${newId()}.json`;
  await shell.write(argsFile, JSON.stringify(args));
  return shell.start(scriptCommand(shell.platform, script, argsFile));
}

/** Runs a short command of the script (`list`, `read`, `stop`) and returns its one result. */
export async function scriptResult(shell: ComputerShell, args: ScriptArgs): Promise<Json> {
  let result: Json | undefined;
  const rest: string[] = [];
  const view = await followJob(
    shell,
    await startScript(shell, args),
    {
      feed(line: string) {
        const row = parseObject(line);
        if (row?.yesimbot === "result") result = row;
        else if (line.trim()) rest.push(line.trim().slice(0, 300));
      },
    },
    1000,
  );
  if (!result) throw new Error(`脚本没有给出结果（${view.state}，退出码 ${String(view.exitCode)}）${rest.length ? `：${rest.slice(-3).join(" ")}` : ""}`);
  if (result.error === "failed") throw new Error(String(result.detail));
  const { yesimbot: _marker, ...fields } = result;
  return fields;
}

/** The script's list for the model: the times in the one display format, the states in words. */
export function listedSessions(result: Json, now: number): Json {
  const sessions = ((result.sessions as Json[]) ?? []).map((row) => ({
    id: row.id,
    cli: row.cli,
    ...(row.name ? { name: row.name } : {}),
    project: row.project,
    state: STATES[String(row.state)] ?? row.state,
    lastActivity: formatCompactTimestamp(Number(row.lastActivity)),
    ...(typeof row.cacheExpiresAt === "number"
      ? { cacheExpiresAt: formatCompactTimestamp(row.cacheExpiresAt), cacheMinutesLeft: minutesFrom(row.cacheExpiresAt, now) }
      : {}),
  }));
  const quota = (result.quota ?? {}) as Json;
  return {
    sessions,
    quota: Object.fromEntries(Object.entries(quota).map(([cli, text]) => [cli, text ?? "没有额度数据"])),
  };
}

/** A task's end: its status and the report the main conversation receives. */
export function codingReport(
  target: CodingTarget,
  stream: ExecutorStream,
  view: { exitCode?: number | null; state: string },
  now: number,
): { status: TaskStatus; result: string } {
  const dir = target.project || stream.project;
  const who = `${CLI_NAMES[target.cli]} 会话「${target.name || (target.session ?? "新会话").slice(0, 8)}」${dir ? `（${dir}）` : ""}`;
  const ended = stream.ended ?? {
    reason: "failed" as const,
    detail: `电脑上的脚本没有报告结果就结束了（退出码 ${String(view.exitCode)}）。${stream.tail ? `\n${stream.tail}` : ""}`,
  };
  const said = stream.final ? `\n最后的回复：\n${stream.final}` : "";
  const asked = stream.final && /[?？]\s*$/.test(stream.final);
  let status: TaskStatus = "succeeded";
  let text: string;
  switch (ended.reason) {
    case "completed":
      text = asked ? `${who}这一轮结束了，最后一句是在向主人提问，它在等回答。${said}` : `${who}这一轮完成了。${said}`;
      break;
    case "asking":
      text = `${who}在等主人回答：\n${questionText(stream)}\n用 coding_session_send 带 message 回答它。`;
      break;
    case "idle":
      text = `${who}现在没有在运行，没有需要等的。${said}`;
      break;
    case "stopped":
      status = "cancelled";
      text = `${who}这一轮被中止了：${ended.detail ?? "被停止。"}${said}`;
      break;
    case "refused":
      status = "failed";
      text = `${who}没有发送：${ended.detail ?? "被拒绝。"}${stream.questions.length ? `\n它问的是：\n${questionText(stream)}\n主人回答后用 coding_session_send 发给它，这条消息还需要的话在那之后重新发。` : ""}`;
      break;
    default: {
      status = "failed";
      const limit = /limit|usage|quota|额度/i.test(ended.detail ?? "");
      text = `${who}${limit ? "额度用完了" : "出错了"}：${ended.detail ?? "没有给出原因。"}${said}`;
    }
  }
  const notes = [
    stream.cacheExpiresAt && stream.cacheExpiresAt > now
      ? `提示缓存到 ${formatCompactTimestamp(stream.cacheExpiresAt)} 失效（还有 ${minutesFrom(stream.cacheExpiresAt, now)} 分钟）。`
      : "",
    stream.quota ? `额度：${stream.quota}` : "",
  ].filter(Boolean);
  return { status, result: [text, ...notes].join("\n") };
}

function questionText(stream: ExecutorStream): string {
  return stream.questions
    .map(
      (item, index) =>
        `${stream.questions.length > 1 ? `${index + 1}. ` : ""}${item.question}${item.options.length ? `（选项：${item.options.join(" / ")}）` : ""}`,
    )
    .join("\n");
}

function minutesFrom(at: number, now: number): number {
  return Math.max(0, Math.round((at - now) / 60_000));
}
