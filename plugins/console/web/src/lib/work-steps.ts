import { Checklist, ClipboardCheck, DocumentText as FileText, Globe, Monitor, Search, TerminalSquare as SquareTerminal, Gear as Wrench } from "reicon-vue";
import type { Component } from "vue";

import { TASK_PICTURE_PATH, type WorkStep } from "../../../src/shared/work";

export const STEP_STATUS: Record<WorkStep["status"], string> = { running: "正在执行", ok: "完成", failed: "没成功", unknown: "结果未知" };
const LABELS: Record<string, string> = {
  computer_exec: "命令行",
  computer_job: "后台命令",
  computer_browser: "浏览器",
  computer_ui: "桌面操作",
  computer_switch: "切换电脑",
  remote_file: "远端文件",
  read: "查看",
  read_file: "读文件",
  write_file: "写文件",
  edit_file: "改文件",
  list_files: "列文件",
  search_files: "搜索文件",
  read_tool_output: "翻看输出",
  render: "生成图片",
  annotate_image: "标注图片",
  task_report: "提交结果",
  task_plan: "更新计划",
  task_lessons: "整理经验",
  task_history: "查以前的任务",
  task_create: "交给后台",
  task_status: "查看任务",
  task_control: "管理任务",
  task_agent: "管理 Bot",
  task_session: "管理会话",
  subagent: "派子代理",
  group_say: "在群里说",
  group_history: "翻群聊记录",
  send_message: "发消息",
  finish: "结束",
  reply_owner: "回复主人",
  pin: "记清单",
  recall: "查记忆",
  remember: "记记忆",
  update_instructions: "改做事约定",
  update_role_card: "改人设",
  heartbeat_preferences: "心跳偏好",
  ctx_search: "搜索历史",
  ctx_expand: "展开历史",
  git: "Git",
  bash: "终端",
  search_web: "网页搜索",
  web_search: "网页搜索",
  search_images: "图片搜索",
  read_webpage: "读取网页",
  import_image_reference: "导入参考图",
  generate_image: "生成图片",
  edit_image: "修改图片",
  list_conversations: "查看对话列表",
  read_conversation: "读取对话",
  search_conversations: "搜索对话",
  relay_to_conversation: "转告对话",
  schedule_list: "查看定时任务",
  schedule_create: "新建定时任务",
  schedule_update: "修改定时任务",
  schedule_delete: "删除定时任务",
  gmail: "查看邮件",
  gmail_draft: "写邮件草稿",
  gmail_send: "发邮件",
  gmail_modify: "整理邮件",
  google_calendar: "查看日历",
  google_calendar_write: "修改日历",
  google_drive: "查看网盘",
  google_drive_write: "修改网盘",
  sticker_preview: "看表情包",
  sticker_search: "找表情包",
  sticker_send: "发表情包",
  sticker_steal: "收藏表情包",
  sticker_manage: "整理表情包",
  notification_link: "通知链接",
  web_create_reaction: "贴表情",
  onebot_get_forward_message: "读合并转发",
  onebot_ocr_image: "识别图片文字",
  onebot_create_reaction: "贴表情",
  onebot_set_essence: "设精华消息",
  onebot_group_admin: "管理群",
  onebot_set_qq_profile: "改 QQ 资料",
  xiaoheihe: "查看小黑盒",
  xiaoheihe_publish: "发布到小黑盒",
  instance_memory_read: "查看记忆",
  instance_memory_write: "修改记忆",
  instance_config_read: "查看设置",
  instance_config_write: "修改设置",
  instance_extension_read: "查看扩展",
  instance_extension_write: "安装或移除扩展",
  instance_model_switch: "切换模型",
  instance_connections: "查看连接",
  instance_logs: "查看日志",
  instance_shell: "实例命令行",
  instance_groups: "查看 Bot 群",
  instance_group_write: "修改 Bot 群",
  instance_tasks: "查看任务",
  instance_task_control: "管理任务",
  instance_skills: "查看技能",
  instance_skill_write: "写技能",
  instance_skill_delete: "删除技能",
  instance_mcp_script_export: "取出 MCP 脚本",
  instance_mcp_script_install: "安装 MCP 脚本",
  coding_sessions: "查看编程会话",
  coding_session_read: "读取编程会话",
  coding_session_send: "给编程会话发消息",
  coding_wait: "排队等待",
  coding_away: "电脑断开",
  muse_note: "Muse 的说明",
  muse_approval: "等待批准",
};
/** Input fields that say what a call was about, most telling first. */
const SUBJECT_KEYS = ["query", "q", "url", "path", "command", "title", "name", "instruction", "prompt", "id", "jobId"];
const JOB_ACTIONS: Record<string, string> = { read: "查看输出", stop: "停止", list: "列出后台命令" };
/** What each `computer_ui` command does. */
const DESKTOP_ACTIONS: Record<string, string> = {
  describe: "查看用法",
  sequence: "连续操作",
  snapshot: "读取窗口元素",
  find: "找元素",
  get: "读取元素",
  is: "检查元素",
  screenshot: "截图",
  click: "点击",
  double_click: "双击",
  triple_click: "三击",
  right_click: "右键点击",
  type: "输入",
  set_value: "填写",
  clear: "清空",
  focus: "聚焦",
  select: "选择",
  toggle: "切换",
  check: "勾选",
  uncheck: "取消勾选",
  expand: "展开",
  collapse: "收起",
  scroll: "滚动",
  scroll_to: "滚动到",
  press: "按键",
  hover: "悬停",
  drag: "拖动",
  mouse_move: "移动鼠标",
  mouse_click: "点击",
  mouse_wheel: "滚动",
  launch: "启动",
  close_app: "关闭程序",
  list_apps: "查看运行的程序",
  list_windows: "查看窗口",
  list_displays: "查看显示器",
  focus_window: "切到窗口",
  resize_window: "调整窗口大小",
  move_window: "移动窗口",
  minimize: "最小化窗口",
  maximize: "最大化窗口",
  restore: "还原窗口",
  clipboard_get: "读取剪贴板",
  clipboard_set: "设置剪贴板",
  wait: "等待",
};
/** Tools whose icon already says what was used, so their step is named by what it did alone. */
const TOLD_BY_ICON = new Set(["computer_exec", "bash", "computer_browser", "computer_ui"]);
const PLAN_MARKS: Record<string, string> = { done: "✓", in_progress: "→", pending: "○" };
/** Actions whose text is what was typed. */
const TYPED = new Set(["fill", "type", "set_value", "clipboard_set"]);
/** Where a picture is kept with its conversation; the console reads no other address. */
const STORED = /^(?:artifact|asset):\/\//;
/** Characters one block shows; the server already keeps a long value's start and end. */
const TEXT_LIMIT = 8000;
/** Characters of a step's one-line summary. */
const SUMMARY_LIMIT = 160;

/** A picture a step took, made or looked at, with the points its action hit, in the picture's pixels. */
export interface StepPicture {
  uri: string;
  width?: number;
  height?: number;
  points?: { x: number; y: number }[];
}

/**
 * How one step of the bot's work reads in the console: a command (or a one-line action), a few facts about how it
 * ended, its pictures and its output. Text typed into pages and controls is not
 * shown: a password field cannot be told apart reliably.
 */
export interface StepView {
  label: string;
  /** One line saying what this call did, for the head of its detail and its tab. */
  summary: string;
  /** What the model said a command was for; the summary when given. */
  intent?: string;
  /** A command line, shown as code. */
  command?: string;
  /** One line for an action that is not a command, or the file it was about. */
  line?: string;
  /** The rest of the input, field by field, when there is nothing simpler to say. */
  input?: string;
  meta: string[];
  outputs: { label: string; text: string; error?: boolean }[];
  pictures?: StepPicture[];
}

export function stepLabel(tool: string): string {
  return LABELS[tool] ?? tool;
}

/** Whether a step's line has to name the tool, as its icon does not. */
export function namesTool(tool: string): boolean {
  return !TOLD_BY_ICON.has(tool);
}

/** Where the console shows a picture of the task's step. */
export function pictureUrl(task: string, picture: StepPicture): string {
  return `${TASK_PICTURE_PATH}?${new URLSearchParams({ id: task, uri: picture.uri })}`;
}

export function stepIcon(tool: string): Component {
  if (tool === "computer_exec" || tool === "computer_job" || tool === "bash") return SquareTerminal;
  if (tool === "computer_browser" || tool === "read_webpage") return Globe;
  if (tool.startsWith("computer_")) return Monitor;
  if (tool === "task_report") return ClipboardCheck;
  if (tool === "task_plan") return Checklist;
  if (/search/.test(tool)) return Search;
  if (/file|read|directory/i.test(tool)) return FileText;
  return Wrench;
}

export function describeStep(step: WorkStep): StepView {
  const input = record(step.input);
  const view: StepView = { label: stepLabel(step.tool), summary: "", meta: [], outputs: [] };
  const pictures = picturesOf(step.output);
  if (pictures.length) view.pictures = pictures;
  const { description, ...rest } = input;
  if (typeof description === "string" && description.trim()) view.intent = oneLine(description);
  if ((step.tool === "computer_exec" || step.tool === "bash") && typeof input.command === "string") {
    view.command = input.command;
    if (typeof input.cwd === "string" && input.cwd) view.meta.push(`目录 ${input.cwd}`);
    if (input.background === true) view.meta.push("在后台运行");
    if (typeof input.timeoutMs === "number") view.meta.push(`最多等 ${seconds(input.timeoutMs)}`);
    shellOutput(step.output, view);
  } else if (step.tool === "computer_job") {
    view.line = [JOB_ACTIONS[String(input.action)] ?? String(input.action ?? ""), typeof input.jobId === "string" ? input.jobId : ""].filter(Boolean).join(" ");
    shellOutput(step.output, view);
  } else if (step.tool === "computer_browser") {
    view.line = browserLine(input);
    if (input.action === "sequence" && Array.isArray(input.actions))
      view.outputs.push({ label: "步骤", text: input.actions.map((item, index) => `${index + 1}. ${browserLine(record(item))}`).join("\n") });
    browserOutput(step.output, view);
  } else if (step.tool === "computer_ui") {
    view.line = desktopLine(input);
    const args = record(input.args);
    if (input.tool === "sequence" && Array.isArray(args.actions))
      view.outputs.push({ label: "步骤", text: args.actions.map((item, index) => `${index + 1}. ${desktopLine(record(item))}`).join("\n") });
    // The picture shows how a finished action went; anything else is said in words.
    if (step.output !== undefined && (!pictures.length || step.status === "failed" || record(step.output).isError === true))
      view.outputs.push({ label: "结果", text: plain(step.output), error: step.status === "failed" });
  } else if (step.tool === "read" && typeof input.uri === "string") {
    readOutput(input.uri, step.output, view);
  } else if (step.tool === "task_plan" && Array.isArray(input.items)) {
    const items = input.items.map(record);
    const done = items.filter((item) => item.status === "done").length;
    const current = items.find((item) => item.status === "in_progress");
    view.line = `${done}/${items.length} 步完成${typeof current?.text === "string" ? `，正在：${current.text}` : ""}`;
    view.outputs.push({ label: "计划", text: items.map((item) => `${PLAN_MARKS[String(item.status)] ?? "○"} ${String(item.text ?? "")}`).join("\n") });
  } else if (step.tool === "task_report") {
    view.line = `状态：${String(input.status ?? "")}`;
    if (typeof input.result === "string" && input.result.trim()) view.outputs.push({ label: "报告", text: clip(input.result) });
  } else {
    const { path, ...others } = rest;
    if (typeof path === "string") view.line = path;
    const shown = typeof path === "string" || view.intent ? others : step.input;
    if (shown !== undefined && shown !== null && (typeof shown !== "object" || Object.keys(shown).length)) view.input = plain(shown);
    if (step.output !== undefined && (!pictures.length || step.status === "failed"))
      view.outputs.push({ label: "结果", text: plain(step.output), error: step.status === "failed" });
  }
  view.summary = view.intent ?? oneLine(view.command ?? view.line ?? subject(rest));
  // One field that the heading already says is not said again.
  if (Object.keys(input).length === 1 && Object.values(input)[0] === view.summary) delete view.input;
  return view;
}

/** A command's or a background command's result: exit code, standard output and errors, and Core's explanation. */
function shellOutput(output: unknown, view: StepView) {
  if (output === undefined) return;
  if (typeof output === "string") {
    view.outputs.push({ label: "结果", text: clip(output), error: true });
    return;
  }
  const result = record(output);
  // computer_exec nests the command's result in `output`; the sandbox's bash returns it as is.
  const inner = record(result.output ?? (typeof result.exitCode === "number" ? result : undefined));
  if (typeof inner.exitCode === "number") view.meta.push(`退出码 ${inner.exitCode}`);
  if (inner.timedOut === true) view.meta.push("到时被终止");
  if (typeof inner.signal === "string") view.meta.push(`信号 ${inner.signal}`);
  if (typeof inner.jobId === "string") view.meta.push(`后台编号 ${inner.jobId}`);
  if (typeof inner.durationMs === "number") view.meta.push(`用时 ${seconds(inner.durationMs)}`);
  const stdout = typeof inner.stdout === "string" ? inner.stdout : typeof inner.output === "string" ? inner.output : "";
  const stderr = typeof inner.stderr === "string" ? inner.stderr : "";
  if (stdout.trim()) view.outputs.push({ label: "输出", text: clip(stdout) });
  if (stderr.trim()) view.outputs.push({ label: "错误输出", text: clip(stderr), error: true });
  const note = [result.code, result.message].filter((part): part is string => typeof part === "string" && !!part).join("：");
  if (note) view.outputs.push({ label: "说明", text: note, error: result.status !== "succeeded" });
  if (!stdout.trim() && !stderr.trim() && typeof inner.exitCode === "number") view.meta.push("没有输出");
  if (!view.outputs.length && !Object.keys(inner).length) view.outputs.push({ label: "结果", text: plain(output), error: result.status !== "succeeded" });
}

function browserLine(input: Record<string, unknown>): string {
  const ref = typeof input.ref === "string" ? ` ${input.ref}` : "";
  switch (input.action) {
    case "navigate":
      return `打开 ${String(input.url ?? "")}`;
    case "click":
      return `点击${ref}`;
    case "fill":
      return `填写${ref}（${typedLength(input)}，不显示内容）`;
    case "press":
      return `按键 ${String(input.key ?? "")}`;
    case "inspect":
      return typeof input.find === "string" ? `在页面里找「${input.find}」` : "读取页面";
    case "screenshot":
      return Array.isArray(input.region) ? "放大截图" : "截图";
    case "click_at":
      return `点击画面位置 (${String(input.x)}, ${String(input.y)})`;
    case "open":
      return `新开标签页 ${String(input.url ?? "")}`;
    case "close":
      return "关闭标签页";
    case "wait":
      return typeof input.text === "string" ? `等「${input.text}」出现，最多 ${seconds(Number(input.ms))}` : `等待 ${seconds(Number(input.ms))}`;
    case "sequence":
      return `连续操作 ${Array.isArray(input.actions) ? input.actions.length : ""} 步`;
    case "tabs":
      return "查看标签页";
    case "type":
      return `逐键输入（${typedLength(input)}，不显示内容）`;
    case "hotkey":
      return `组合键 ${String(input.keys ?? "")}`;
    case "scroll": {
      const notches = Number(input.dy);
      return `在画面位置 (${String(input.x)}, ${String(input.y)}) ${notches > 0 ? "向下" : "向上"}滚动 ${Math.abs(notches)} 格`;
    }
    case "drag": {
      const from = typeof input.ref === "string" ? ` ${input.ref}` : `画面位置 (${String(input.x)}, ${String(input.y)})`;
      const to = typeof input.toRef === "string" ? input.toRef : `(${String(input.toX)}, ${String(input.toY)})`;
      return `从${from} 拖到 ${to}`;
    }
    case "upload":
      return `上传 ${Array.isArray(input.files) ? input.files.map(String).join("、") : ""}${ref ? ` 到${ref}` : ""}`;
    default:
      return String(input.action ?? "浏览器操作");
  }
}

function desktopLine(input: Record<string, unknown>): string {
  const args = record(input.args);
  const action = DESKTOP_ACTIONS[String(input.tool)] ?? String(input.tool ?? "桌面操作");
  if (input.tool === "sequence") return `${action} ${Array.isArray(args.actions) ? args.actions.length : ""} 步`;
  if (input.tool === "wait" && typeof args.ms === "number") return `${action} ${seconds(args.ms)}`;
  if (TYPED.has(String(input.tool))) return `${action}（${typedLength(args)}，不显示内容）`;
  const at = typeof args.xy === "string" ? args.xy : typeof args.x === "number" ? `${args.x}, ${String(args.y)}` : "";
  if (at) return `${action}画面位置 (${at})`;
  const target = [args.combo, args.app, args.name, args.tool, args.ref_id, args.window_id].find((item) => typeof item === "string" && item);
  return target ? `${action} ${String(target)}` : action;
}

/** What was looked at: a picture is shown itself, a text's words; a model that cannot see got a picture in words. */
function readOutput(uri: string, output: unknown, view: StepView) {
  const result = record(output);
  const filename = typeof result.filename === "string" ? result.filename : "";
  view.line = view.pictures ? (uri.startsWith("artifact://computer_") ? "截图" : filename || "图片") : uri;
  if (typeof result.error === "string") view.outputs.push({ label: "说明", text: result.error, error: true });
  if (typeof result.text === "string" && result.text && (!view.pictures || result.imageMode === "vision"))
    view.outputs.push({ label: view.pictures ? "转述" : "内容", text: clip(result.text) });
}

/** The pictures a result carries: a computer's screen, a picture made or edited, one looked at. */
function picturesOf(output: unknown): StepPicture[] {
  const result = record(output);
  const candidates = [
    result.picture ? { ...record(result.picture), width: result.width, height: result.height } : result,
    ...(Array.isArray(result.images) ? result.images.map(record) : []),
  ];
  return candidates.flatMap((item: Record<string, unknown>) => {
    const shown = result.picture || item.sendMessageMarkup || String(item.mediaType).startsWith("image/");
    if (!shown || typeof item.uri !== "string" || !STORED.test(item.uri)) return [];
    const size = typeof item.width === "number" && typeof item.height === "number" ? { width: item.width, height: item.height } : {};
    return { uri: item.uri, ...size, ...(Array.isArray(item.points) ? { points: item.points as StepPicture["points"] } : {}) };
  });
}

/** The page it ended on, Core's or the device's explanation, and the page text. Element lists are left out. */
function browserOutput(output: unknown, view: StepView) {
  if (output === undefined) return;
  if (typeof output === "string") {
    view.outputs.push({ label: "结果", text: clip(output), error: true });
    return;
  }
  const result = record(output);
  const inner = record(result.output);
  // With a picture the page comes as the text beside it.
  const page = typeof inner.snapshot === "string" ? inner : record(inner.page ?? result.page ?? parsed(result.text));
  const where = [page.title, page.url].filter((part): part is string => typeof part === "string" && !!part);
  if (where.length) view.meta.push(`页面：${where.join(" · ")}`);
  const note = [result.code, result.message, page.note].filter((part): part is string => typeof part === "string" && !!part).join("：");
  if (note) view.outputs.push({ label: "说明", text: note, error: result.status !== "succeeded" });
  if (inner.found === false) view.meta.push("没有等到");
  if (Array.isArray(inner.tabs) && inner.tabs.length)
    view.outputs.push({
      label: "标签页",
      text: inner.tabs
        .map(record)
        .map((tab) => [tab.title, tab.url].filter(Boolean).join(" · "))
        .join("\n"),
    });
  if (typeof page.text === "string" && page.text.trim()) view.outputs.push({ label: "页面正文", text: clip(page.text) });
}

/** A copy without what was typed: the text of fill/type actions, also inside `sequence` steps and a desktop action's `args`. */
function masked(value: unknown, depth = 0, within = false): unknown {
  if (depth > 8 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => masked(item, depth + 1));
  const entry = value as Record<string, unknown>;
  const typed = within || TYPED.has(String(entry.action)) || TYPED.has(String(entry.tool));
  return Object.fromEntries(
    Object.entries(entry).map(([key, item]) => [
      key,
      typed && (key === "text" || key === "value") && typeof item === "string"
        ? `（${item.length} 个字，不显示）`
        : masked(item, depth + 1, typed && key === "args"),
    ]),
  );
}

/** The field a call was about (a query, an address, a path), or its first short text. Typed text is never one. */
function subject(input: Record<string, unknown>): string {
  for (const key of SUBJECT_KEYS) if (typeof input[key] === "string" && input[key]) return input[key];
  const typed = TYPED.has(String(input.action));
  const text = Object.entries(input).find(([key, value]) => typeof value === "string" && value && !(typed && (key === "text" || key === "value")));
  return text ? String(text[1]) : "";
}

/** The first line, cut to what fits a heading. */
function oneLine(text: string): string {
  const lines = text.trim().split("\n");
  const first = lines[0]!.trim();
  const short = first.length > SUMMARY_LIMIT ? `${first.slice(0, SUMMARY_LIMIT)}…` : first;
  return lines.length > 1 && short === first ? `${short} …` : short;
}

function typedLength(input: Record<string, unknown>): string {
  const text = typeof input.text === "string" ? input.text : typeof input.value === "string" ? input.value : "";
  return `${text.length} 个字`;
}

function plain(value: unknown): string {
  return clip(typeof value === "string" ? value : readable(masked(value)));
}

/** A value for reading: one field a line, nested ones and longer texts indented below their name; empty ones are left out. */
function readable(value: unknown): string {
  if (Array.isArray(value)) return value.map((item) => `- ${indented(readable(item)).trimStart()}`).join("\n");
  if (value === null || typeof value !== "object") return String(value ?? "");
  return Object.entries(value)
    .filter(([, item]) => item !== null && item !== undefined && item !== "" && !(Array.isArray(item) && !item.length))
    .map(([key, item]) => {
      const text = readable(item);
      return typeof item === "object" || text.includes("\n") ? `${key}:\n${indented(text)}` : `${key}: ${text}`;
    })
    .join("\n");
}

function indented(text: string): string {
  return text.replace(/^/gm, "  ");
}

/** The object a JSON text holds; anything else holds none. */
function parsed(text: unknown): unknown {
  try {
    return typeof text === "string" ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

function clip(text: string): string {
  return text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}\n…` : text;
}

function seconds(ms: number): string {
  return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} 秒` : `${Math.round(ms / 60_000)} 分钟`;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
