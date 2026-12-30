<template>
  <div class="behavior">
    <TopicFeedback :state="subscription.state" label="机器人配置" />
    <Alert v-if="subscription.state.data && !core" as="p">当前运行环境没有可编辑的机器人核心。</Alert>
    <SettingsGroup v-if="core && !editor.state.config && editor.state.loading" :title="CARDS[part][0]" aria-busy="true">
      <div class="grid gap-2 p-2"><Skeleton v-for="n in 3" :key="n" class="h-10" /></div>
    </SettingsGroup>
    <div v-else-if="editor.state.config && visibleSections.length" class="grid gap-10">
      <SettingsGroup v-for="block in blocks" :key="block.title" :title="block.title">
        <fieldset :disabled="busy || !writable" class="contents">
          <template v-for="section in block.sections" :key="section.rows[0]!.path.join('.')">
            <div v-if="section.requires === 'session' && sharedSessions && policy.state.loading" class="grid gap-2 p-2" aria-busy="true">
              <Skeleton v-for="n in 2" :key="n" class="h-10" />
            </div>
            <template v-else-if="section.requires !== 'session' || !sharedSessions || policy.state.config">
              <template v-for="row in section.rows.filter(shownRow)" :key="`${row.path.join('.')}:${row.kind ?? ''}`">
                <GroupRow v-if="row.kind === 'follow'" :title="row.label" :help="row.help" value="辅助模型" :to="{ name: 'settings-models' }" />
                <GroupRow v-else-if="row.kind === 'zone' || row.kind === 'thinking'" :title="row.label" :help="row.help"
                  ><PickerMenu
                    class="w-44 max-w-full sm:w-52"
                    field
                    :label="row.label"
                    :model-value="choice(row.path)"
                    :options="row.kind === 'zone' ? zoneOptions(choice(row.path)) : THINKING_OPTIONS"
                    @update:model-value="setText(row, $event)"
                /></GroupRow>
                <GroupRow v-else-if="row.kind === 'time'" :title="row.label" :help="row.help"
                  ><Input
                    class="w-44 max-w-full rounded-[10px] border-transparent bg-group-tile shadow-none sm:w-52 dark:bg-group-tile"
                    :aria-label="row.label"
                    pattern="([01]\d|2[0-3]):[0-5]\d"
                    maxlength="5"
                    :placeholder="String(schemaDefault(schema, row.path) ?? '')"
                    :value="String(value(row.path) ?? '')"
                    @change="setTime(row, $event)"
                /></GroupRow>
                <GroupRow v-else-if="row.unit === undefined" :title="row.label" :help="row.help"
                  ><Switch :aria-label="row.label" :model-value="flag(row.path)" @update:model-value="setFlag(row, $event)"
                /></GroupRow>
                <GroupRow v-else :title="row.label" :help="row.help"
                  ><span class="flex w-44 max-w-full items-center gap-2 sm:w-52"
                    ><Input
                      class="min-w-0 flex-1 rounded-[10px] border-transparent bg-group-tile shadow-none dark:bg-group-tile"
                      :aria-label="row.label"
                      type="number"
                      :min="row.min"
                      :max="row.max"
                      step="any"
                      :value="shown(row.path, row.scale)"
                      :placeholder="row.kind === 'limit' && value(row.path) === null ? '不限' : (row.empty ?? placeholder(row.path, row.scale))"
                      @change="setNumber(row, $event)"
                    /><span class="w-10 shrink-0 whitespace-nowrap text-sm text-muted-foreground">{{ row.unit }}</span></span
                  ></GroupRow
                >
              </template>
            </template>
          </template>
        </fieldset>
      </SettingsGroup>
    </div>
  </div>
</template>
<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";

import type { PluginSchemaSnapshot, PluginsSnapshot } from "../../../src/shared/plugin-config";
import GroupRow from "../components/group/GroupRow.vue";
import SettingsGroup from "../components/group/SettingsGroup.vue";
import PickerMenu from "../components/PickerMenu.vue";
import { Alert } from "../components/ui/alert";
import { Input } from "../components/ui/input";
import { Skeleton } from "../components/ui/skeleton";
import { Switch } from "../components/ui/switch";
import { useLive, useSession } from "../context";
import { api } from "../lib/api";
import { MODEL_THINKING_LEVELS } from "../lib/model-thinking";
import type { PickerOption } from "../lib/picker";
import { flattenPlugins, pluginIdentity } from "../lib/plugin-config";
import { toast, toastErrors } from "../lib/toast";
import TopicFeedback from "../shell/TopicFeedback.vue";
import { createAutosave } from "../state/autosave";
import { createConfigFieldsEditor, readPath, schemaAt, schemaDefault } from "../state/config-fields";
import { createContextPolicyEditor } from "../state/context-policy";

/**
 * Core settings in two places (user, 2026-12-08): `speaking` on 对话 (how replies go out), `runtime` on 系统 › 运行 (context,
 * background bots, input and network, bot groups). Every change saves at once and offers 撤销; nothing waits for a save bar.
 */
type Part = "speaking" | "runtime";
const props = defineProps<{ part: Part }>();
/** The cards of each part, in order. */
const CARDS: Record<Part, readonly string[]> = {
  speaking: ["发送节奏"],
  runtime: ["上下文", "后台 bot", "定时任务和心跳", "长期记忆", "输入和网络", "Bot 群聊"],
};
/** Core fields each part owns; everything else in the core config is left exactly as read. */
const PART_FIELDS: Record<Part, readonly string[]> = {
  speaking: ["pacing", "customInnerThought"],
  runtime: [
    "session",
    "tasks",
    "timeZone",
    "schedules",
    "heartbeat",
    "memory",
    "pins",
    "imageInput",
    "videoInput",
    "inboundImages",
    "inboundMediaMiB",
    "modelRetries",
    "modelStream",
    "resourceReadTimeout",
    "groupRelays",
  ],
};
const FIELDS = PART_FIELDS[props.part];

/**
 * A row without `unit` is a switch; numbers are shown in `unit` and stored divided by `scale`. `follow` only points
 * elsewhere; `limit` is a number that, cleared, means no limit (`null`); `zone` is a time zone, `time` a time of day,
 * `thinking` a thinking level.
 */
interface Row {
  path: string[];
  label: string;
  /** What it does, for someone who never set it. */
  help: string;
  kind?: "follow" | "limit" | "zone" | "time" | "thinking";
  unit?: string;
  scale?: number;
  min?: number;
  max?: number;
  /** Stored as typed, not as a whole number. */
  fraction?: true;
  /** Placeholder when the plugin has no default. */
  empty?: string;
}
interface Section {
  part: Part;
  card: string;
  /** Host-managed for members: hidden when the projected schema lacks it. */
  requires?: string;
  rows: Row[];
}
const sections: Section[] = [
  {
    part: "speaking",
    card: "发送节奏",
    rows: [
      {
        path: ["pacing", "charactersPerSecond"],
        label: "打字速度",
        help: "连发几条时，后一条按这个速度停顿，像真人在打字。越大发得越快",
        unit: "字 / 秒",
        min: 1,
      },
      {
        path: ["pacing", "maxTotalDelayMs"],
        label: "最长发送延迟",
        help: "一次回复里打字停顿的总时间上限，到了以后剩下的消息很快发完",
        unit: "秒",
        scale: 1000,
        min: 0.001,
      },
      { path: ["customInnerThought"], label: "记录内部判断", help: "每次说话或不说话时记下一句原因，只留在记录里，不会发出去" },
    ],
  },
  {
    part: "runtime",
    card: "上下文",
    requires: "session",
    rows: [
      {
        path: ["session", "magicContext", "idleTriggerTokens"],
        label: "闲时整理阈值",
        help: "主 bot 一次读入的内容达到这个长度后，等这一轮结束，把较早的对话整理成摘要。调小更省用量，早先的细节也更早变成摘要",
        unit: "Token",
        min: 8000,
        empty: "默认 100000",
      },
      {
        path: ["session", "magicContext", "triggerTokens"],
        label: "运行时整理阈值",
        help: "一轮还没结束就达到这个长度时，不等结束，马上整理。要比闲时整理阈值大",
        unit: "Token",
        min: 8000,
        empty: "默认 250000",
      },
      {
        path: ["session", "magicContext", "keptToolResults"],
        label: "保留工具结果",
        help: "整理时先把较早的工具结果收成一行，最近这么多条保持原样。原文仍在对话记录里",
        unit: "条",
        min: 0,
        empty: "默认 10",
      },
      {
        path: ["session", "magicContext", "recentPercent"],
        label: "保留最近对话",
        help: "最近的对话始终保持原文，最多占闲时整理阈值八成的这个比例",
        unit: "%",
        min: 0,
        max: 50,
        empty: "默认 20",
      },
      {
        path: ["session", "magicContext", "summaryPercent"],
        label: "摘要上限",
        help: "所有对话摘要加起来最多占闲时整理阈值八成的这个比例，超出时较早、较次要的摘要写得更短",
        unit: "%",
        min: 0,
        max: 50,
        empty: "默认 20",
      },
      {
        path: ["pins", "residentMaxChars"],
        label: "钉住清单上限",
        help: "bot 自己记的待办和口径每次都带上，总字数到了上限，较久没更新的先不列出",
        unit: "字",
        min: 0,
      },
      {
        path: ["pins", "maxItems"],
        label: "钉住清单条数",
        help: "每个会话最多记这么多条待办和口径，记满后 bot 要先划掉或合并旧的才能再记",
        unit: "条",
        min: 1,
      },
      { path: ["auxiliaryModel"], kind: "follow", label: "压缩模型", help: "写对话摘要的模型。没有设置辅助模型时用对话模型" },
    ],
  },
  {
    part: "runtime",
    card: "后台 bot",
    requires: "session",
    rows: [
      {
        path: ["session", "backgroundCompaction", "reserveTokens"],
        label: "压缩预留空间",
        help: "后台 bot 的上下文离模型窗口上限只剩这么多时，把较早的经过压缩成一份交接。调大压缩得更早",
        unit: "Token",
        min: 1,
        empty: "默认 32768",
      },
      {
        path: ["session", "backgroundCompaction", "recentPercent"],
        label: "压缩后保留近期消息",
        help: "压缩时原样保留的最近消息，按占模型窗口的比例算，更早的写进交接",
        unit: "%",
        min: 0,
        max: 100,
        empty: "默认 25",
      },
      {
        path: ["session", "backgroundCompaction", "idleMinutes"],
        label: "闲置压缩时间",
        help: "后台 bot 的会话停了这么久再继续时，先压缩再接着做。没到闲置压缩起点就不压缩，0 表示从不",
        unit: "分钟",
        min: 0,
        empty: "默认 60",
      },
      {
        path: ["session", "backgroundCompaction", "idlePercent"],
        label: "闲置压缩起点",
        help: "闲置后再继续时，上下文占到模型窗口的这个比例才压缩",
        unit: "%",
        min: 0,
        max: 100,
        empty: "默认 50",
      },
      {
        path: ["session", "backgroundCompaction", "lessonsMergeChars"],
        label: "经验合并阈值",
        help: "后台 bot 会记下做事的经验。超过这个字数后，下次压缩时合并重复的、删掉过时的，0 表示不合并",
        unit: "字",
        min: 0,
        empty: "默认 12000",
      },
    ],
  },
  {
    part: "runtime",
    card: "后台 bot",
    rows: [
      { path: ["tasks", "maxMinutes"], label: "任务时限上限", help: "主 bot 委派任务时最多能给多长时间。到时只提醒主 bot，不会停掉任务", unit: "分钟", min: 5 },
      { path: ["tasks", "scheduleMinutes"], label: "定时任务时限", help: "在后台执行的定时任务和心跳，做到这么久还没完就停止", unit: "分钟", min: 1 },
      {
        path: ["tasks", "maxContinuations"],
        label: "自动接续次数",
        help: "一件事没做完时，主 bot 可以不等你开口就接着委派。连续到这个次数会停下来向你说明，你发消息后重新计数",
        unit: "次",
        min: 1,
      },
      { path: ["tasks", "maxRunning"], label: "同时运行任务", help: "同时进行的后台任务数量，超出的排队", unit: "个", min: 1 },
      { path: ["tasks", "maxSubagents"], label: "同时运行子代理", help: "一个任务或一个会话可以把工作分给几个子代理一起做，超出的排队", unit: "个", min: 1 },
      {
        path: ["tasks", "lookupSteps"],
        label: "当场查证步数",
        help: "对话里的 bot 可以当场派只读的子代理去查资料，查到这么多步就要给出回答",
        unit: "步",
        min: 1,
      },
      { path: ["tasks", "lookupSeconds"], label: "当场查证时间", help: "对话最多等子代理这么久，到时用已经查到的回答", unit: "秒", min: 10 },
      {
        path: ["tasks", "codingSkipPermissions"],
        label: "编程会话免确认",
        help: "bot 发给 Claude Code 和 Codex 的工作不逐项请求许可，直接执行。关闭后按你在电脑上给它们设的权限执行，需要许可的操作会停下来或被拒绝",
      },
    ],
  },
  {
    part: "runtime",
    card: "定时任务和心跳",
    rows: [
      {
        path: ["timeZone"],
        kind: "zone",
        label: "时区",
        help: "bot 看到和说出的时间、每天从几点算起、新建计划的执行时间都按它算。已有的计划保持各自的时区",
      },
      { path: ["schedules", "minCronIntervalMinutes"], label: "周期任务最短间隔", help: "重复执行的定时任务，两次之间至少隔这么久", unit: "分钟", min: 1 },
      { path: ["schedules", "maxEnabledSchedules"], label: "每会话定时任务上限", help: "一个会话里同时启用的定时任务数量，暂停的不算", unit: "个", min: 1 },
      {
        path: ["schedules", "thinkingLevel"],
        kind: "thinking",
        label: "定时任务思考等级",
        help: "在后台执行的定时任务动手前思考多少。越高越仔细，也更慢、用量更高。在对话里执行的定时任务按对话模型的设置",
      },
    ],
  },
  {
    part: "runtime",
    card: "定时任务和心跳",
    rows: [
      {
        path: ["heartbeat", "thinkingLevel"],
        kind: "thinking",
        label: "心跳思考等级",
        help: "在后台执行的心跳动手前思考多少。越高越仔细，也更慢、用量更高。在对话里执行的心跳按对话模型的设置",
      },
      {
        path: ["heartbeat", "temperature"],
        label: "心跳温度",
        help: "在后台执行的心跳说话的随意程度，越高越随意，越低越稳定。子 Bot 自己设了温度的按它的。在对话里执行的心跳按对话模型的设置",
        unit: "",
        min: 0,
        max: 2,
        fraction: true,
        empty: "跟随模型",
      },
      { path: ["heartbeat", "quietStart"], kind: "time", label: "免打扰开始", help: "从这个时间起心跳不运行。和结束时间相同表示没有免打扰。定时任务照常执行" },
      { path: ["heartbeat", "quietEnd"], kind: "time", label: "免打扰结束", help: "到这个时间心跳恢复运行" },
      {
        path: ["heartbeat", "dailyNotices"],
        label: "心跳每天主动说话",
        help: "一个会话里心跳每天最多主动说几次，到了以后照常做事，只有紧急的会马上告诉你。0 表示只说紧急的",
        unit: "次",
        min: 0,
      },
      {
        path: ["heartbeat", "cooldownMinutes"],
        label: "心跳说话间隔",
        help: "心跳说过一次后至少隔这么久再说，紧急的不受限制",
        unit: "分钟",
        min: 0,
      },
    ],
  },
  {
    part: "runtime",
    card: "长期记忆",
    rows: [
      {
        path: ["memory", "residentMaxChars"],
        label: "常驻记忆上限",
        help: "每次请求直接带上的记忆正文总字数，最近改过的主题优先，其余的只列出主题、需要时再打开。调大用量也更高",
        unit: "字",
        min: 0,
      },
    ],
  },
  {
    part: "runtime",
    card: "输入和网络",
    rows: [
      { path: ["imageInput"], label: "图片输入", help: "让能看图的模型直接看到聊天里的图片" },
      { path: ["videoInput"], label: "视频输入", help: "让模型直接看 MP4 视频，先确认对话模型支持视频" },
      { path: ["inboundImages"], label: "单条消息图片上限", help: "一条消息最多读取多少张图片，合并转发的聊天记录算一条", unit: "张", min: 1, max: 100 },
      { path: ["inboundMediaMiB"], label: "单条消息附件总量", help: "一条消息里的附件加起来最多接收多大", unit: "MiB", min: 1, max: 500 },
      { path: ["modelRetries"], label: "模型请求重试", help: "模型服务限流、出错或断线时自动重试几次，已经做完的操作不会重复执行", unit: "次", min: 0, max: 5 },
      { path: ["modelStream"], label: "模型流式请求", help: "边生成边接收。有些中转服务会拒绝或中断非流式的请求，一般保持开启" },
      { path: ["resourceReadTimeout"], label: "资源下载超时", help: "下载聊天里的图片和文件最多等多久", unit: "秒", min: 1 },
    ],
  },
  {
    part: "runtime",
    card: "Bot 群聊",
    rows: [
      {
        path: ["groupRelays"],
        kind: "limit",
        label: "互相唤醒上限",
        help: "网页群聊里，你每说一句话后 bot 之间最多互相叫起几次。0 表示不互相叫起，留空不限",
        unit: "次",
        min: 0,
        max: 200,
      },
    ],
  },
];

const session = useSession();
const subscription = useLive().use<PluginsSnapshot>("plugins");
onUnmounted(subscription.release);
const core = computed(() => flattenPlugins(subscription.state.data?.tree ?? []).find((item) => item.name === "yesimbot" && !item.group));
const writable = computed(() => !!subscription.state.data?.writable && !!core.value && !core.value.locked);
const sharedSessions = computed(() => session.state.role === "owner" && session.state.features.accounts);
const usesPolicy = computed(() => sharedSessions.value && FIELDS.includes("session"));
// The owner's session settings are the shared context policy; the rest is the core config.
const editor = createConfigFieldsEditor(usesPolicy.value ? FIELDS.filter((field) => field !== "session") : FIELDS, { savedNotice: "" });
onUnmounted(editor.dispose);
const policy = createContextPolicyEditor();
onUnmounted(policy.dispose);
toastErrors(
  () => policy.state.error,
  () => (policy.state.error = ""),
  () => policy.state.busy,
  () => () => void retryPolicy(),
);
toastErrors(
  () => editor.state.error,
  () => (editor.state.error = ""),
  () => editor.state.busy,
  () => (editor.state.config ? undefined : () => void load()),
);
const autosave = createAutosave({
  read: (path) => readPath(target(path).state.value, path),
  target: (path) => target(path),
  disposed: () => disposed,
  notify: (text, undo) => toast(text, "ok", undefined, undo && { label: "撤销", run: undo }),
});
/** Only loading blocks the card; a save in flight does not (later changes queue behind it). */
const busy = computed(() => editor.state.loading || policy.state.loading);
let disposed = false,
  generation = 0;
onUnmounted(() => {
  disposed = true;
  generation++;
});

// Members receive a schema without host-managed fields (session); only shown fields are editable.
const schema = ref<PluginSchemaSnapshot["schema"]>();
async function load() {
  const path = core.value?.path;
  if (!path || busy.value || autosave.saving.value) return;
  const token = ++generation;
  void api<PluginSchemaSnapshot>("/yesimbot/api/v1/plugins/schema?name=yesimbot")
    .then((result) => {
      if (!disposed && token === generation) schema.value = result.schema;
    })
    .catch(() => {});
  await Promise.all([editor.load(path), ...(usesPolicy.value ? [policy.load("shared")] : [])]);
}
// Enable/disable renames the key (`~yesimbot`); that is the same instance, so keep the editor.
watch(
  () => core.value?.path,
  (path, previous) => {
    if (!path) return;
    if (previous && pluginIdentity(path) === pluginIdentity(previous)) editor.state.path = path;
    else void load();
  },
  { immediate: true },
);
function retryPolicy() {
  if (!disposed && !busy.value && !autosave.saving.value) return policy.state.config ? policy.checkStatus() : policy.load("shared");
}

const shared = (path: readonly string[]) => sharedSessions.value && path[0] === "session";
const target = (path: readonly string[]) => (shared(path) ? policy : editor);
const value = autosave.value;
const has = (path: readonly string[]) =>
  shared(path) || (schema.value === undefined ? path[0] !== "session" || value(path) !== undefined : !!schemaAt(schema.value, path));
const visibleSections = computed(() => sections.filter((section) => section.part === props.part && (!section.requires || has([section.requires]))));
/** The part's cards that have something to show. One editor saves them all. */
const blocks = computed(() =>
  CARDS[props.part]
    .map((title) => ({ title, sections: visibleSections.value.filter((section) => section.card === title) }))
    .filter((card) => card.sections.length),
);

/** Saves at once; a change made while another is saving goes out right after it, with any others made meanwhile. */
function commit(label: string, changes: [readonly string[], unknown][]) {
  if (disposed || busy.value || !writable.value) return;
  void autosave.commit(label, changes);
}
const shownRow = (row: Row) => row.kind === "follow" || has(row.path);
/** Displayed numbers are converted from stored units (ms → s). */
const shown = (path: readonly string[], scale = 1) => {
  const current = value(path);
  return typeof current === "number" ? round(current / scale) : "";
};
const placeholder = (path: readonly string[], scale = 1) => {
  const fallback = schemaDefault(schema.value, path);
  return typeof fallback === "number" ? `默认 ${round(fallback / scale)}` : "默认";
};
const round = (number: number) => String(Math.round(number * 1000) / 1000);
function setNumber(row: Row, event: Event) {
  if (disposed || busy.value || !writable.value || !has(row.path)) return;
  const input = event.target as HTMLInputElement;
  // Cleared, a limit is lifted; any other number goes back to its default.
  if (input.value.trim() === "") return commit(row.label, [[row.path, row.kind === "limit" ? null : undefined]]);
  const number = Number(input.value);
  if (!Number.isFinite(number) || !input.checkValidity()) return void (input.value = shown(row.path, row.scale));
  commit(row.label, [[row.path, row.fraction ? number : Math.round(number * (row.scale ?? 1))]]);
}
const flag = (path: readonly string[]) => {
  const current = value(path);
  return typeof current === "boolean" ? current : schemaDefault(schema.value, path) === true;
};
const zoneOptions = (current: string): PickerOption[] => [
  { value: "", label: "服务器时区" },
  ...[...new Set([...(current ? [current] : []), ...Intl.supportedValuesOf("timeZone")])].map((zone) => ({ value: zone, label: zone })),
];
const THINKING_OPTIONS: PickerOption[] = [{ value: "", label: "跟随模型" }, ...MODEL_THINKING_LEVELS.map((level) => ({ value: level, label: level }))];
const choice = (path: readonly string[]) => String(value(path) ?? schemaDefault(schema.value, path) ?? "");
function setTime(row: Row, event: Event) {
  const input = event.target as HTMLInputElement;
  if (input.value.trim() === "") return commit(row.label, [[row.path, undefined]]);
  if (!input.checkValidity()) return void (input.value = String(value(row.path) ?? ""));
  setText(row, input.value);
}
function setText(row: Row, text: string) {
  if (disposed || busy.value || !writable.value || !has(row.path)) return;
  commit(row.label, [[row.path, text]]);
}
function setFlag(row: Row, enabled: boolean) {
  if (disposed || busy.value || !writable.value || !has(row.path)) return;
  commit(row.label, [[row.path, enabled]]);
}
</script>
<style scoped>
@reference "../styles/app.css";

.behavior {
  display: grid;
  gap: 12px;
  min-width: 0;
}
</style>
