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
                <GroupRow v-if="row.kind === 'follow'" :title="row.label" value="辅助模型" :to="{ name: 'settings-models' }" />
                <GroupRow v-else-if="row.unit === undefined" :title="row.label"
                  ><Switch :aria-label="row.label" :model-value="flag(row.path)" @update:model-value="setFlag(row, $event)"
                /></GroupRow>
                <GroupRow v-else :title="row.label"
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
import { Alert } from "../components/ui/alert";
import { Input } from "../components/ui/input";
import { Skeleton } from "../components/ui/skeleton";
import { Switch } from "../components/ui/switch";
import { useLive, useSession } from "../context";
import { api } from "../lib/api";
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
const CARDS: Record<Part, readonly string[]> = { speaking: ["发送节奏"], runtime: ["上下文", "后台 bot", "长期记忆", "输入和网络", "Bot 群聊"] };
/** Core fields each part owns; everything else in the core config is left exactly as read. */
const PART_FIELDS: Record<Part, readonly string[]> = {
  speaking: ["pacing", "customInnerThought"],
  runtime: [
    "session",
    "tasks",
    "schedules",
    "memory",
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
 * elsewhere; `limit` is a number that, cleared, means no limit (`null`).
 */
interface Row {
  path: string[];
  label: string;
  kind?: "follow" | "limit";
  unit?: string;
  scale?: number;
  min?: number;
  max?: number;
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
      { path: ["pacing", "charactersPerSecond"], label: "打字速度", unit: "字 / 秒", min: 1 },
      { path: ["pacing", "maxTotalDelayMs"], label: "最长发送延迟", unit: "秒", scale: 1000, min: 0.001 },
      { path: ["customInnerThought"], label: "记录内部判断" },
    ],
  },
  {
    part: "runtime",
    card: "上下文",
    requires: "session",
    rows: [
      { path: ["session", "magicContext", "idleTriggerTokens"], label: "闲时整理阈值", unit: "Token", min: 8000, empty: "默认 100000" },
      { path: ["session", "magicContext", "triggerTokens"], label: "运行时整理阈值", unit: "Token", min: 8000, empty: "默认 250000" },
      { path: ["auxiliaryModel"], kind: "follow", label: "压缩模型" },
    ],
  },
  {
    part: "runtime",
    card: "后台 bot",
    requires: "session",
    rows: [
      { path: ["session", "backgroundCompaction", "reserveTokens"], label: "压缩预留空间", unit: "Token", min: 1, empty: "默认 32768" },
      { path: ["session", "backgroundCompaction", "recentPercent"], label: "压缩后保留近期消息", unit: "%", min: 0, max: 100, empty: "默认 25" },
      { path: ["session", "backgroundCompaction", "idleMinutes"], label: "闲置压缩时间", unit: "分钟", min: 0, empty: "默认 60" },
      { path: ["session", "backgroundCompaction", "idlePercent"], label: "闲置压缩起点", unit: "%", min: 0, max: 100, empty: "默认 50" },
      { path: ["session", "backgroundCompaction", "lessonsMergeChars"], label: "经验合并阈值", unit: "字", min: 0, empty: "默认 12000" },
    ],
  },
  {
    part: "runtime",
    card: "后台 bot",
    rows: [
      { path: ["tasks", "maxMinutes"], label: "任务时限上限", unit: "分钟", min: 5 },
      { path: ["tasks", "scheduleMinutes"], label: "定时任务时限", unit: "分钟", min: 1 },
      { path: ["tasks", "maxContinuations"], label: "自动接续次数", unit: "次", min: 1 },
      { path: ["tasks", "maxRunning"], label: "同时运行任务", unit: "个", min: 1 },
      { path: ["tasks", "maxSubagents"], label: "每个任务同时运行子代理", unit: "个", min: 1 },
      { path: ["tasks", "handoffHours"], label: "人工交接有效期", unit: "小时", min: 1 },
      { path: ["schedules", "minCronIntervalMinutes"], label: "周期任务最短间隔", unit: "分钟", min: 1 },
      { path: ["schedules", "maxEnabledSchedules"], label: "每会话定时任务上限", unit: "个", min: 1 },
    ],
  },
  {
    part: "runtime",
    card: "长期记忆",
    rows: [
      { path: ["memory", "maxActivePerScope"], label: "每范围记忆上限", unit: "条", min: 1 },
      { path: ["memory", "residentMaxChars"], label: "常驻记忆上限", unit: "字", min: 0 },
      { path: ["memory", "residentPeople"], label: "群聊常驻记忆人数", unit: "人", min: 0 },
      { path: ["memory", "residentIdleMinutes"], label: "闲置后刷新常驻记忆", unit: "分钟", min: 1 },
    ],
  },
  {
    part: "runtime",
    card: "输入和网络",
    rows: [
      { path: ["imageInput"], label: "图片输入" },
      { path: ["videoInput"], label: "视频输入" },
      { path: ["inboundImages"], label: "单条消息图片上限", unit: "张", min: 1, max: 100 },
      { path: ["inboundMediaMiB"], label: "单条消息附件总量", unit: "MiB", min: 1, max: 500 },
      { path: ["modelRetries"], label: "模型请求重试", unit: "次", min: 0, max: 5 },
      { path: ["modelStream"], label: "模型流式请求" },
      { path: ["resourceReadTimeout"], label: "资源下载超时", unit: "秒", min: 1 },
    ],
  },
  {
    part: "runtime",
    card: "Bot 群聊",
    rows: [{ path: ["groupRelays"], kind: "limit", label: "互相唤醒上限", unit: "次", min: 0, max: 200 }],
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
  commit(row.label, [[row.path, Math.round(number * (row.scale ?? 1))]]);
}
const flag = (path: readonly string[]) => {
  const current = value(path);
  return typeof current === "boolean" ? current : schemaDefault(schema.value, path) === true;
};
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
