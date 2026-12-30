<template>
  <section ref="taskList" class="tasks" :aria-label="instanceWide ? '我的定时计划' : '本会话定时任务'" :aria-busy="loading">
    <h4 v-if="group" class="text-xs font-normal text-muted-foreground">定时任务</h4>
    <Alert v-if="!enabled" variant="warn" as="p">定时任务已关闭，任务不会执行。</Alert>
    <LoadingRows v-if="!snapshot && loading" label="正在读取计划" />
    <p v-else-if="snapshot && !snapshot.available" class="arrive text-sm text-muted-foreground">暂不可用</p>
    <p v-else-if="snapshot?.available && !tasks.length" class="arrive text-sm text-muted-foreground">暂无计划</p>
    <!-- A group's panel holds its work too, so it shows the first few. -->
    <LimitedList
      v-else-if="snapshot?.available"
      v-model:open="allOpen"
      class="arrive"
      :items="tasks"
      :limit="group ? undefined : Infinity"
      :button-label="`查看全部 ${tasks.length} 项`"
      dialog-title="定时任务"
    >
      <template #row="{ item: task }">
        <div v-if="layout === 'list'" class="plan-row">
          <button type="button" class="grid min-w-0 flex-1 gap-1 text-left" :disabled="!!deleting" @click="openTask(task, $event)">
            <strong class="truncate text-sm font-medium">{{ task.title }}</strong
            ><span class="truncate text-xs text-muted-foreground"
              ><template v-if="agent === undefined">负责：{{ task.agent ?? destination(task) }} · </template
              ><template v-else-if="!agent">{{ destination(task) }} · </template
              ><template v-if="groupTitle(task)"># {{ groupTitle(task) }} · </template>下次：{{ when(task)
              }}<template v-if="agent !== undefined && task.lastResult">
                · 上次：{{ time(task.lastResult.occurrenceAt, task.timeZone) }} {{ outcome(task) }}</template
              ></span
            >
          </button>
          <button v-if="switchable(task)" type="button" class="plan-state" :disabled="!enabled || switching === task.id" @click="toggle(task)">
            {{ states[task.state] }}
          </button>
          <span v-else class="plan-state">{{ states[task.state] ?? task.state }}</span>
        </div>
        <div v-else class="side-row plain-plan">
          <button type="button" class="min-w-0 flex-1 text-left" :disabled="!!deleting" @click="openTask(task, $event)">
            <strong class="plain-title">{{ task.title }}</strong
            ><span class="side-row-meta"
              ><template v-if="task.agent"
                ><SubBotAvatar :name="task.agent" v-bind="avatars?.[task.agent]" style="--avatar-size: 16px" /><span class="truncate">{{ task.agent }}</span
                ><span aria-hidden="true">·</span></template
              ><span class="truncate">{{ switchable(task) ? when(task) : (states[task.state] ?? task.state) }}</span></span
            >
          </button>
          <Switch
            v-if="switchable(task)"
            :model-value="task.state === 'enabled'"
            :disabled="!enabled || switching === task.id"
            :aria-label="`启用${task.title}`"
            @update:model-value="toggle(task)"
          />
        </div>
      </template>
    </LimitedList>
    <Dialog :open="!!selected" @update:open="updateOpen">
      <DialogContent class="max-h-[90dvh] overflow-y-auto sm:max-w-2xl" :aria-describedby="undefined" @close-auto-focus="restoreFocus">
        <template v-if="selected && !editing" #actions>
          <Button
            v-if="selected.state !== 'cancelled'"
            variant="ghost"
            size="icon-sm"
            class="rounded-full"
            aria-label="立即运行"
            title="立即运行"
            :disabled="!enabled || !!deleting || loading || starting || selected.lastResult?.status === 'submitting'"
            @click="runNow(selected, $event.currentTarget as HTMLElement)"
            ><Play
          /></Button>
          <Button variant="ghost" size="icon-sm" class="rounded-full" aria-label="执行记录" title="执行记录" @click="openRuns"><History /></Button>
          <Button
            v-if="selected.state === 'enabled' || selected.state === 'paused'"
            variant="ghost"
            size="icon-sm"
            class="rounded-full"
            aria-label="修改计划"
            title="修改计划"
            :disabled="!enabled || !!deleting || loading"
            @click="editing = selected.id"
            ><Pencil
          /></Button>
          <Button
            variant="ghost"
            size="icon-sm"
            class="rounded-full text-destructive hover:text-destructive"
            aria-label="删除"
            title="删除"
            :disabled="!enabled || !!deleting || loading"
            @click="remove(selected)"
            ><Trash2
          /></Button>
        </template>
        <template v-if="selected">
          <DialogHeader class="text-left"
            ><DialogTitle class="break-words leading-snug">{{ editing ? "修改计划" : selected.title }}</DialogTitle></DialogHeader
          >
          <ScheduleEditor v-if="editing === selected.id" :key="selected.id" ref="scheduleEditor" :task="selected" @saved="saved" @cancel="cancelEditing" />
          <template v-else>
            <p class="text-xs text-muted-foreground">{{ states[selected.state] ?? selected.state }}</p>
            <dl class="task-meta">
              <div>
                <dt>执行计划</dt>
                <dd>{{ rule(selected) }}{{ selected.timeZone === snapshot?.timeZone ? "" : ` · ${selected.timeZone}` }}</dd>
              </div>
              <div>
                <dt>下次执行</dt>
                <dd>{{ selected.nextRunAt ? time(selected.nextRunAt, selected.timeZone) : "—" }}</dd>
              </div>
              <div>
                <dt>所属会话</dt>
                <dd v-if="groupTitle(selected)"># {{ groupTitle(selected) }}</dd>
                <dd v-else>
                  {{ platformName(selected.platform) }} · {{ selected.type === "direct" ? "私聊" : selected.type === "shared" ? "共享会话" : "群聊" }}
                  {{ displayChannelId(selected.platform, selected.channelId) }}
                </dd>
              </div>
              <div>
                <dt>机器人</dt>
                <dd>{{ selected.selfId }}</dd>
              </div>
              <div v-if="selected.agent">
                <dt>负责</dt>
                <dd>{{ selected.agent }}</dd>
              </div>
              <div v-if="selected.watch?.checkedAt">
                <dt>最近检查</dt>
                <dd>{{ time(selected.watch.checkedAt, selected.timeZone) }}{{ selected.watch.problem ? ` · ${selected.watch.problem}` : "" }}</dd>
              </div>
              <div v-if="selected.lastResult">
                <dt>{{ selected.watch ? "最近执行" : "最近触发" }}</dt>
                <dd>{{ time(selected.lastResult.occurrenceAt, selected.timeZone) }} · {{ outcome(selected) }}</dd>
              </div>
              <div>
                <dt>{{ selected.purpose === "heartbeat" ? "心跳方式" : "发送方式" }}</dt>
                <dd>
                  {{
                    selected.purpose === "heartbeat"
                      ? selected.delivery === "silent"
                        ? "静默（后台检查）"
                        : "显式（在对话里唤醒）"
                      : selected.groupId
                        ? "发到群聊"
                        : selected.delivery === "silent"
                          ? "后台执行"
                          : "发送到会话"
                  }}
                </dd>
              </div>
            </dl>
            <section class="space-y-2">
              <h4 class="text-sm font-medium">任务内容</h4>
              <p class="task-prompt">{{ selected.prompt }}</p>
            </section>
            <section v-if="selected.watch" class="space-y-2">
              <h4 class="text-sm font-medium">检查命令</h4>
              <p class="task-prompt font-mono">{{ selected.watch.command }}</p>
            </section>
            <section v-if="selected.watching?.length" class="space-y-2">
              <h4 class="text-sm font-medium">在照看的事</h4>
              <ul class="grid gap-3 text-sm">
                <li v-for="(item, index) in selected.watching" :key="index" class="[overflow-wrap:anywhere]">
                  {{ item.what }}<span v-if="item.state" class="mt-1 block text-muted-foreground">{{ item.state }}</span>
                </li>
              </ul>
            </section>
          </template>
        </template>
      </DialogContent>
    </Dialog>
    <ScheduleRunHistory v-if="selected && runsOpen" :task="selected" @close="closeRuns" @close-auto-focus="restoreRunsFocus" />
  </section>
</template>
<script setup lang="ts">
import { displayChannelId } from "@yesimbot/contracts/platforms";
import { History, Pen as Pencil, Play, Trash2 } from "reicon-vue";
import { computed, onBeforeUnmount, ref, watch } from "vue";

import type { BotsSnapshot, BotView } from "../../../src/shared/agents";
import type { ScheduledTask, ScheduleRunResult, SchedulesSnapshot } from "../../../src/shared/schedules";
import { api, ApiError } from "../lib/api";
import { confirmDialog } from "../lib/dialog";
import { formatScheduleTime as time } from "../lib/schedule-runs";
import { platformName, terms } from "../lib/terms";
import { dismissToast, toast } from "../lib/toast";
import { useTopic } from "../lib/use-topic";
import LimitedList from "./LimitedList.vue";
import LoadingRows from "./LoadingRows.vue";
import ScheduleEditor from "./ScheduleEditor.vue";
import ScheduleRunHistory from "./ScheduleRunHistory.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";
import { Switch } from "./ui/switch";

/** `group` shows that group's schedules instead of the conversation's (a group's sidebar). */
const props = withDefaults(
  defineProps<{
    enabled?: boolean;
    scope: { platform: string; selfId?: string; channelId: string; type: string };
    group?: string;
    /** 子 bot pictures by name, for the rows. */
    avatars?: Record<string, Pick<BotView, "avatar" | "engine" | "look"> | undefined>;
    /** One bot's schedules, of every conversation; empty: those the main bot does itself. */
    agent?: string;
    /** `list` is the page's own layout: rows parted by hairlines, the state at the right. */
    layout?: "list";
  }>(),
  {
    enabled: true,
  },
);
const emit = defineEmits<{ dirty: [value: boolean] }>();
const taskList = ref<HTMLElement>(),
  selectedId = ref(""),
  scheduleEditor = ref<{ cancel(): Promise<void> }>(),
  editing = ref("");
const deleting = ref("");
const allOpen = ref(false);
const runsOpen = ref(false);
let runsTrigger: HTMLElement | undefined;
watch(selectedId, () => (runsOpen.value = false));
function openRuns(event: MouseEvent) {
  runsTrigger = event.currentTarget as HTMLElement;
  runsOpen.value = true;
}
/** What ran while the records were open is on its row and in its window too. */
function closeRuns() {
  runsOpen.value = false;
  void load();
}
function restoreRunsFocus(event: Event) {
  event.preventDefault();
  if (runsTrigger?.isConnected) runsTrigger.focus();
}
watch(editing, (value) => emit("dirty", !!value));
const snapshot = ref<SchedulesSnapshot>();
// The page of every bot lists the instance's schedules; beside a conversation there are only its own (user, 2026-12-02).
const instanceWide = computed(() => props.layout === "list" && props.agent === undefined);
/** The group a schedule is in: one of its members', or the main bot's own, made in its conversation there. */
const groupOf = (task: ScheduledTask) => agents.data?.groups.find((group) => (task.groupId ? group.id === task.groupId : group.channel === task.channelId));
/** The web chat is one conversation to its owner, also for schedules made in an earlier one of it. */
const inScope = (task: ScheduledTask) =>
  task.platform === props.scope.platform &&
  task.type === props.scope.type &&
  (task.platform === "web" || (task.selfId === props.scope.selfId && task.channelId === props.scope.channelId));
/** Newest first by creation time, else last edit; plans from an older server without either keep the server's order, after dated ones. */
const recentness = (task: ScheduledTask) => Date.parse(task.createdAt ?? task.updatedAt ?? "") || 0;
const tasks = computed(() =>
  (snapshot.value?.tasks ?? [])
    .filter((task) =>
      props.agent !== undefined
        ? (task.agent ?? "") === props.agent
        : props.group
          ? groupOf(task)?.id === props.group
          : instanceWide.value || (inScope(task) && !task.groupId && !groupOf(task)),
    )
    .sort((a, b) => recentness(b) - recentness(a)),
);
const selected = computed(() => tasks.value.find((task) => task.id === selectedId.value));
let lastTrigger: HTMLElement | undefined,
  closing = false;
function openTask(task: ScheduledTask, event?: MouseEvent) {
  if (deleting.value || editing.value) return;
  lastTrigger = event?.currentTarget as HTMLElement | undefined;
  allOpen.value = false;
  selectedId.value = task.id;
}
/** Closing never saves and never asks: an open edit is dropped with the dialog unless it is being saved. */
async function updateOpen(open: boolean) {
  if (open || closing || deleting.value) return;
  if (editing.value) {
    closing = true;
    try {
      await scheduleEditor.value?.cancel();
    } finally {
      closing = false;
    }
  } else selectedId.value = "";
}
function cancelEditing() {
  editing.value = "";
  if (closing) selectedId.value = "";
}
function restoreFocus(event: Event) {
  event.preventDefault();
  const target = lastTrigger?.isConnected ? lastTrigger : taskList.value?.querySelector<HTMLElement>("button:not(:disabled)");
  target?.focus();
}
const loading = ref(false);
let generation = 0;
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
  generation++;
  emit("dirty", false);
});

const states = { enabled: "已启用", paused: "已暂停", completed: "已完成", cancelled: "已取消" };
// `accepted` predates reported outcomes: submitted, result unknown.
const results = {
  submitting: "正在执行",
  accepted: "结果未知",
  completed: "已结束",
  undelivered: "未发送回复",
  failed: "执行失败",
  missed: "已错过",
  interrupted: "已中断",
};
function outcome(task: ScheduledTask): string {
  const last = task.lastResult;
  if (!last) return "";
  return (task.purpose === "heartbeat" || task.delivery === "silent") && last.status === "completed" && last.notified !== undefined
    ? last.notified
      ? "已通知"
      : task.purpose === "heartbeat"
        ? "检查完成，无需通知"
        : "完成，无需通知"
    : (results[last.status] ?? last.status);
}
function rule(task: ScheduledTask): string {
  if (task.kind === "once") return `仅一次 · ${task.at ? time(task.at, task.timeZone) : "—"}`;
  const interval = /^\*\/(\d+) \* \* \* \*$/.exec(task.cron ?? "");
  const minutes = Number(interval?.[1]);
  if (minutes > 0 && minutes < 60 && 60 % minutes === 0) return `每 ${minutes} 分钟${task.watch ? "检查" : ""}`;
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(task.cron ?? "");
  return daily ? `每天 ${daily[2].padStart(2, "0")}:${daily[1].padStart(2, "0")}` : `重复 · ${task.cron ?? "—"}`;
}
const agents = useTopic<BotsSnapshot>("agents");
const groupTitle = (task: ScheduledTask) => groupOf(task)?.title;
function destination(task: ScheduledTask): string {
  if (task.platform === "web") return terms.chat;
  const kind = task.type === "direct" ? "私聊" : task.type === "shared" ? "共享会话" : "群聊";
  return `${platformName(task.platform)} · ${kind} ${displayChannelId(task.platform, task.channelId)}`;
}

async function load() {
  const token = ++generation;
  loading.value = true;
  try {
    const result = await api<SchedulesSnapshot>("/yesimbot/api/v1/schedules", undefined, { fresh: true });
    if (!disposed && token === generation) snapshot.value = result;
  } catch {
    if (!disposed && token === generation)
      toast(`定时任务加载失败，请点击刷新重试。${snapshot.value?.available ? " 以下是上次加载的列表。" : ""}`, "danger", undefined, {
        label: "重试",
        run: () => void load(),
      });
  } finally {
    if (!disposed && token === generation) loading.value = false;
  }
}
/**
 * What this list is about, as one value. The chat page hands over a new scope object with every chat update; only a
 * real change of subject may clear the list or close an open plan (user, 2026-11-19: reading a plan got kicked out).
 */
const subject = computed(() => {
  const { platform, selfId, channelId, type } = props.scope;
  return JSON.stringify([props.enabled, ...(props.layout === "list" ? [] : platform === "web" ? [platform, type] : [platform, selfId, channelId, type])]);
});
watch(
  subject,
  () => {
    snapshot.value = undefined;
    editing.value = "";
    selectedId.value = "";
    void load();
  },
  { immediate: true },
);
// Another group, or the private chat, shows other rows of the same list: a plan left open there is closed.
watch(
  () => props.group,
  () => {
    allOpen.value = false;
    editing.value = "";
    selectedId.value = "";
  },
);

const switchable = (task: ScheduledTask) => task.state === "enabled" || task.state === "paused";
/** When it runs: its rule if it repeats, else its one time; a paused plan has no next run. */
const when = (task: ScheduledTask) => (task.kind === "cron" ? rule(task) : task.nextRunAt ? time(task.nextRunAt, task.timeZone) : rule(task));
const switching = ref("");
/** Pauses an enabled plan or resumes a paused one, from its row. */
async function toggle(task: ScheduledTask) {
  if (switching.value || !switchable(task)) return;
  switching.value = task.id;
  try {
    const result = await api<{ ok: boolean; task?: ScheduledTask }>("/yesimbot/api/v1/schedules/update", {
      id: task.id,
      revision: task.revision,
      patch: { state: task.state === "enabled" ? "paused" : "enabled" },
    });
    await replaceRow(result.task);
  } catch (cause) {
    toast(cause instanceof ApiError && cause.code === "schedule_changed" ? "计划刚被改过，已重新读取。" : "没有改成，请重试。", "danger");
    await load();
  } finally {
    switching.value = "";
  }
}

const starting = ref(false);
const RUN_ERRORS: Record<string, string> = {
  schedule_running: "这个计划正在执行。",
  schedule_busy: "同时执行的计划已达上限，请稍后再试。",
  schedule_not_found: "这个计划已经不在了。",
};
/** Has a plan done now, and shows the run in its records; a check that found nothing new starts none. */
/** The notice that a check kept a plan from running, until the next attempt. */
let heldBack: number | undefined;
async function runNow(task: ScheduledTask, trigger: HTMLElement, skipCheck = false) {
  if (starting.value) return;
  if (heldBack !== undefined) dismissToast(heldBack);
  heldBack = undefined;
  starting.value = true;
  try {
    const result = await api<ScheduleRunResult>("/yesimbot/api/v1/schedules/run", { id: task.id, ...(skipCheck ? { skipCheck } : {}) });
    if (disposed) return;
    await replaceRow(result.task);
    if (!result.started) {
      // A first check only records where things stand.
      const problem = result.task?.watch?.problem?.split("\n")[0];
      const why = problem ? "检查失败" : task.watch?.checkedAt ? "检查无变化" : "首次检查已记录当前结果";
      heldBack = toast(`${why}，本次未运行${problem ? `：${problem}` : ""}`, "warn", undefined, {
        label: "跳过检查并运行",
        run: () => void runNow(result.task ?? task, trigger, true),
      });
    } else if (selectedId.value === task.id) {
      runsTrigger = trigger;
      runsOpen.value = true;
    } else toast("已开始运行。");
  } catch (cause) {
    if (disposed) return;
    toast((cause instanceof ApiError && RUN_ERRORS[cause.code]) || "没有运行，请重试。", "danger");
    await load();
  } finally {
    starting.value = false;
  }
}

/** Replaces only that row. One this view does not list (another scope, or a raced refresh) is never inserted here. */
async function replaceRow(task?: ScheduledTask) {
  const list = snapshot.value?.tasks;
  const index = task && list ? list.findIndex((item) => item.id === task.id) : -1;
  if (task && list && index >= 0) list[index] = task;
  else await load();
}
async function saved(task?: ScheduledTask) {
  editing.value = "";
  // The dialog closes once the plan is saved.
  selectedId.value = "";
  toast("定时任务已保存。");
  await replaceRow(task);
}
async function remove(task: ScheduledTask) {
  if (deleting.value || editing.value) return;
  deleting.value = task.id;
  try {
    if (
      !(await confirmDialog({
        title: `删除「${task.title}」？`,
        message: "计划和执行记录将一并删除，已提交的执行不受影响。此操作无法撤销。",
        confirmLabel: "删除任务",
        danger: true,
      })) ||
      disposed
    )
      return;
    const result = await api<{ ok: boolean }>("/yesimbot/api/v1/schedules/delete", { id: task.id, revision: task.revision });
    if (result?.ok !== true) throw new Error("unconfirmed");
    if (disposed) return;
    if (snapshot.value) snapshot.value.tasks = snapshot.value.tasks.filter((item) => item.id !== task.id);
    if (selectedId.value === task.id) selectedId.value = "";
    toast("定时任务已删除。");
  } catch (cause) {
    if (!disposed)
      toast(
        cause instanceof ApiError && cause.code === "schedule_changed" ? "任务已被修改或触发，请刷新后重新确认删除。" : "删除未能确认，请刷新列表检查后重试。",
        "danger",
      );
  } finally {
    if (!disposed) deleting.value = "";
  }
}
/** Reads the list again in place; an open edit keeps its task. */
defineExpose({
  reload: () => {
    if (!editing.value && !deleting.value) void load();
  },
});
</script>

<style scoped>
@reference "../styles/app.css";
.tasks {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.task-meta {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 16px;
  font-size: 0.875rem;
}
.task-meta dt {
  @apply text-muted-foreground;
}
.task-meta dd {
  margin-top: 4px;
  overflow-wrap: anywhere;
}
.task-prompt {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 0.875rem;
  line-height: 1.7;
}
@media (max-width: 640px) {
  .task-meta {
    grid-template-columns: minmax(0, 1fr);
  }
}
.plan-row {
  display: flex;
  align-items: center;
  gap: 16px;
  width: 100%;
  min-width: 0;
  padding: 16px 0;
  border-bottom: 1px solid var(--line);
  text-align: left;
}
.plain-plan {
  gap: 12px;
}
.plan-state {
  flex: none;
  padding: 4px 12px;
  border: 1px solid var(--line-strong);
  border-radius: 8px;
  font-size: 12px;
  font-weight: 500;
}
</style>
