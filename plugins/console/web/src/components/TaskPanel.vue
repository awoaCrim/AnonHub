<template>
  <section ref="taskList" class="intent-scope space-y-3" aria-label="活动">
    <p v-if="error && !selected" class="arrive text-sm text-destructive" role="alert">{{ error }}</p>
    <!-- What waits on the owner's approval comes first, beside any conversation. -->
    <ApprovalList v-if="!props.group && props.conversation" @count="approvals = $event" />
    <p v-if="!scoped.length && !approvals && !loading && !error" class="arrive text-sm text-muted-foreground">暂无活动</p>
    <LoadingRows v-if="loading && !scoped.length" label="正在读取活动" />
    <template v-for="group in shownGroups" :key="group.label">
      <section class="arrive space-y-1">
        <div class="flex min-h-8 items-center justify-between">
          <h4 class="text-xs font-normal text-muted-foreground">{{ group.label }}</h4>
          <Button
            v-if="group.items === ended"
            variant="ghost"
            size="icon-sm"
            class="intent-target rounded-full text-muted-foreground"
            aria-label="归档已结束的任务"
            title="全部归档"
            :disabled="!!busy"
            @click="archive(ended)"
            ><Archive class="size-4"
          /></Button>
        </div>
        <LimitedList
          :items="group.items"
          :limit="props.group ? undefined : Infinity"
          :open="listOpen === group.label"
          :button-label="`查看全部 ${group.items.length} 项`"
          :dialog-title="group.label"
          @update:open="(value: boolean) => (listOpen = value ? group.label : '')"
        >
          <template #row="{ item: task }">
            <button v-if="group.working && task.agent" type="button" class="side-row plain-row" :disabled="!!busy" @click="openTask(task, $event)">
              <span class="plain-icon"><SubBotAvatar :name="task.agent" v-bind="avatars?.[task.agent]" style="--avatar-size: 20px" /></span>
              <span class="min-w-0 flex-1">
                <strong class="plain-title">{{ task.agent }}</strong>
                <span class="side-row-meta"
                  ><span class="truncate">{{ sessionOf(task) ?? title(task) }}</span
                  ><span aria-hidden="true">·</span
                  ><span class="shrink-0" :class="{ 'text-primary': task.status === 'running' }">{{ statusLabel(task) }}</span></span
                >
              </span>
            </button>
            <button v-else type="button" class="side-row plain-row" :disabled="!!busy" @click="openTask(task, $event)">
              <span
                class="plain-icon"
                :class="{
                  'text-destructive': task.status === 'failed',
                  'text-primary': active(task),
                }"
                ><component :is="iconFor(task)" class="size-4" :class="{ 'animate-spin': task.status === 'running' }"
              /></span>
              <span class="min-w-0 flex-1">
                <strong class="plain-title">{{ title(task) }}</strong>
                <span class="side-row-meta"
                  ><template v-if="task.agent"
                    ><SubBotAvatar :name="task.agent" v-bind="avatars?.[task.agent]" style="--avatar-size: 16px" /><span class="truncate">{{ task.agent }}</span
                    ><span aria-hidden="true">·</span
                    ><template v-if="sessionOf(task)"
                      ><span class="truncate">{{ sessionOf(task) }}</span
                      ><span aria-hidden="true">·</span></template
                    ></template
                  ><template v-else-if="task.coding"
                    ><span class="truncate">{{ CODING_NAMES[task.coding.cli] }}</span
                    ><span aria-hidden="true">·</span></template
                  ><span v-if="task.status !== 'succeeded'" class="shrink-0">{{ statusLabel(task) }}</span
                  ><span v-if="task.status !== 'succeeded'" aria-hidden="true">·</span><time class="shrink-0">{{ formatTime(task.updatedAt) }}</time></span
                >
                <span v-if="task.group && groupTitles?.[task.group]" class="side-row-meta"
                  ><span class="truncate"># {{ groupTitles[task.group] }}</span></span
                >
                <span v-else-if="elsewhere(task)" class="side-row-meta"
                  ><span class="truncate">{{ conversationOf(task.scope!) }}</span></span
                >
              </span>
            </button>
          </template>
        </LimitedList>
      </section>
    </template>
    <Dialog :open="!!selected" @update:open="updateOpen">
      <DialogContent
        class="task-window h-[min(780px,calc(100dvh-3rem))] max-h-none w-[min(1040px,calc(100vw-3rem))] gap-0 overflow-clip rounded-[22px] p-0 sm:max-w-none max-[760px]:h-dvh max-[760px]:w-screen max-[760px]:rounded-none max-[760px]:border-0"
        :aria-describedby="undefined"
        @close-auto-focus="restoreFocus"
      >
        <template v-if="selected" #actions>
          <Button
            v-if="active(selected)"
            variant="ghost"
            size="icon-sm"
            class="rounded-full"
            aria-label="取消任务"
            title="取消任务"
            :disabled="!!busy"
            @click="act(selected, 'cancel')"
            ><StopCircle
          /></Button>
          <Button v-else variant="ghost" size="icon-sm" class="rounded-full" aria-label="归档" title="归档" :disabled="!!busy" @click="archive([selected])"
            ><Archive
          /></Button>
        </template>
        <div v-if="selected" class="task-layout" :class="{ 'tab-open': tabOpen }">
          <header class="task-head">
            <DialogTitle class="task-title">{{ title(selected) }}</DialogTitle>
            <p class="task-meta">
              <template v-if="selected.agent">{{ selected.agent }} · </template><template v-if="sessionOf(selected)">{{ sessionOf(selected) }} · </template
              >{{ statusLabel(selected) }} · {{ formatTime(selected.updatedAt) }}<template v-if="stepsTotal"> · 已执行 {{ stepsTotal }} 步</template>
            </p>
          </header>
          <aside class="task-side">
            <div ref="tabList" class="task-tabs" role="tablist" aria-orientation="vertical" aria-label="委派和每次工具调用" @keydown="moveTab">
              <button
                type="button"
                role="tab"
                class="task-tab"
                :aria-selected="delegationShown"
                :tabindex="delegationShown ? 0 : -1"
                aria-controls="task-pane"
                @click="pick(DELEGATION)"
              >
                <span class="tab-icon" aria-hidden="true"><FileText class="size-4" /></span>
                <span class="tab-text"
                  ><strong>委派</strong><span class="tab-line">{{ selected.delegation.split("\n")[0] }}</span></span
                >
              </button>
              <button
                v-for="item in tabs"
                :key="item.step.id"
                type="button"
                role="tab"
                class="task-tab"
                :class="item.step.status"
                :aria-selected="tab === item.step.id"
                :tabindex="tab === item.step.id ? 0 : -1"
                aria-controls="task-pane"
                @click="pick(item.step.id)"
              >
                <span class="tab-icon" aria-hidden="true"
                  ><LoaderCircle v-if="item.step.status === 'running'" class="size-4 animate-spin" /><component :is="item.icon" v-else class="size-4"
                /></span>
                <span class="tab-text"
                  ><strong>{{ item.view.label }}</strong
                  ><span v-if="item.view.summary" class="tab-line" :class="{ mono: !!item.view.command && !item.view.intent }">{{
                    item.view.summary
                  }}</span></span
                >
              </button>
              <p v-if="stepsError" class="tab-note text-destructive" role="alert">{{ stepsError }}</p>
              <LoadingRows v-else-if="stepsLoading && !steps.length" label="正在读取执行记录" :count="2" />
              <p v-else-if="!steps.length" class="tab-note">暂无执行记录</p>
              <button
                v-if="selected.result"
                type="button"
                role="tab"
                class="task-tab"
                :class="{ failed: selected.status === 'failed' }"
                :aria-selected="resultShown"
                :tabindex="resultShown ? 0 : -1"
                aria-controls="task-pane"
                @click="pick(RESULT)"
              >
                <span class="tab-icon" aria-hidden="true"><ClipboardCheck class="size-4" /></span>
                <span class="tab-text"
                  ><strong>结果</strong><span class="tab-line">{{ documentPreview(selected.result) }}</span></span
                >
              </button>
            </div>
          </aside>
          <section id="task-pane" ref="pane" class="task-pane" role="tabpanel" aria-live="polite">
            <Button variant="ghost" size="sm" class="task-back" type="button" @click="tabOpen = false"><ArrowLeft class="size-4" />返回</Button>
            <p v-if="error" class="text-sm text-destructive" role="alert">{{ error }}</p>
            <WorkStepView v-if="shownStep" :step="shownStep.step" :index="shownStep.index" />
            <ChatMarkdown v-else-if="delegationShown" class="delegation" :text="selected.delegation" />
            <ChatMarkdown v-else-if="resultShown" class="delegation" :text="selected.result!" />
          </section>
          <!-- What a task waits for stays at the window's bottom edge. -->
          <div v-if="pendingHandoff(selected)" class="task-bar">
            <p class="bar-note">{{ selected.handoff.instruction }}</p>
            <Button type="button" :disabled="!!busy" @click="act(selected, 'resolve-handoff')">已处理，继续任务</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  </section>
</template>
<script setup lang="ts">
import {
  Archive,
  ArrowLeft,
  Check,
  ClipboardCheck,
  HelpCircle as CircleHelp,
  Clock as Clock3,
  DocumentText as FileText,
  Loader as LoaderCircle,
  Minus,
  StopCircle,
  User as UserRound,
  X,
} from "reicon-vue";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";

import type { BotView } from "../../../src/shared/agents";
import type { TaskStepsResponse, WorkStep } from "../../../src/shared/work";
import { api, ApiError } from "../lib/api";
import type { conversationName } from "../lib/conversation-names";
import { documentPreview } from "../lib/document-summary";
import { trackEditor } from "../lib/editor-guard";
import { formatTime } from "../lib/format";
import { toast } from "../lib/toast";
import { useConversationNames } from "../lib/use-conversation-names";
import { useTopic } from "../lib/use-topic";
import { describeStep, stepIcon } from "../lib/work-steps";
import ApprovalList from "./ApprovalList.vue";
import ChatMarkdown from "./ChatMarkdown.vue";
import LimitedList from "./LimitedList.vue";
import LoadingRows from "./LoadingRows.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import WorkStepView from "./WorkStepView.vue";

/** How often an open running task's steps are read again. */
const STEPS_REFRESH_MS = 3000;
const CODING_NAMES = { claude: "Claude Code", codex: "Codex", muse: "Muse" };

type Status = "queued" | "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "unknown";
interface Task {
  id: string;
  instruction: string;
  /** What its latest run was asked to do, in full. */
  delegation: string;
  /** What its latest work was asked for, once that is not the first line of `instruction`. */
  title?: string;
  channel: string;
  session: string;
  /** The 子 bot it was given to. */
  agent?: string;
  /** The session of that bot it is a round of. */
  thread?: string;
  /** The Claude Code / Codex / Muse session it sends into or watches. */
  coding?: { cli: "claude" | "codex" | "muse" };
  /** The group it was handed over in. */
  group?: string;
  /** Whose conversation it came from. */
  scope?: Parameters<typeof conversationName>[0];
  handoff?: { id: string; state: "pending" | "resolved" | "cancelled"; instruction: string; deviceId?: string };
  status: Status;
  updatedAt: number;
  result?: string;
  artifacts?: string[];
  notification?: "pending" | "claimed" | "delivered" | "unknown" | "obsolete" | "skipped";
  pauseReason?: "context_budget";
  /** A later task carries on this paused task's work; it waits for nothing. */
  continuedBy?: string;
}
/** The `tasks` topic: the tasks, and the bots' sessions they are rounds of. */
interface Snapshot {
  items: Task[];
  sessions?: { id: string; agent: string; title: string; group?: string }[];
}
/**
 * `group` shows the work handed over in that group instead of one conversation's (a group's sidebar); beside a
 * conversation, work of a group names it (`groupTitles`, by ID).
 */
const props = defineProps<{
  conversation?: { channel: string; session?: string };
  group?: string;
  groupTitles?: Record<string, string>;
  avatars?: Record<string, Pick<BotView, "avatar" | "engine"> | undefined>;
}>();
const labels: Record<Status, string> = {
  queued: "等待执行",
  running: "执行中",
  waiting: "需要补充",
  succeeded: "已完成",
  failed: "未完成",
  cancelled: "已取消",
  unknown: "已中断",
};
const live = (status: Status) => ["queued", "running", "waiting"].includes(status);
/** Still open: queued, running, or waiting for something — not a paused task another task carries on. */
const active = (task: Task) => live(task.status) && !task.continuedBy;
/** How many approvals and always-allowed tools the panel lists above the tasks. */
const approvals = ref(0);
const taskList = ref<HTMLElement>(),
  tabList = ref<HTMLElement>(),
  pane = ref<HTMLElement>(),
  selectedId = ref(""),
  // The open task's tab: a step's call ID. `follow` keeps the task on its newest step until the user picks one;
  // `tabOpen` shows the tab instead of the list on a narrow screen.
  tab = ref(""),
  follow = ref(false),
  tabOpen = ref(false),
  listOpen = ref(""),
  items = ref<Task[]>([]),
  // Session titles by ID.
  sessions = ref<Record<string, string>>({}),
  loading = ref(true),
  error = ref(""),
  busy = ref(""),
  // What the open task did and is doing (see loadSteps).
  steps = ref<WorkStep[]>([]),
  stepsTotal = ref(0),
  stepsLoading = ref(false),
  stepsError = ref("");
// Beside a conversation every conversation's work shows, the others' named (`elsewhere`); a group's panel keeps its own.
const scoped = computed(() => (props.group ? items.value.filter((t) => t.group === props.group) : props.conversation ? items.value : []));
const conversationOf = useConversationNames();
const elsewhere = (task: Task) => !!task.scope && !!props.conversation && task.channel !== props.conversation.channel;
trackEditor(
  () => false,
  () => !!busy.value,
);
function iconFor(task: Task) {
  if (pendingHandoff(task)) return UserRound;
  return { queued: Clock3, running: LoaderCircle, waiting: CircleHelp, succeeded: Check, failed: X, cancelled: X, unknown: Minus }[task.status];
}
function pendingHandoff(task: Task): task is Task & { handoff: NonNullable<Task["handoff"]> } {
  return task.status === "waiting" && task.handoff?.state === "pending";
}
function statusLabel(task: Task) {
  if (task.continuedBy) return "已暂停，后续任务接着做";
  if (task.status === "waiting" && task.pauseReason === "context_budget") return "已暂停";
  return pendingHandoff(task) ? "等待你处理" : labels[task.status];
}
function title(task: Task) {
  const line = (task.title ?? task.instruction).split("\n")[0]?.slice(0, 100) ?? "";
  // Shown as plain text: without the Markdown marks the instruction may carry.
  return documentPreview(line) || line || "任务";
}

const selected = computed(() => scoped.value.find((task) => task.id === selectedId.value));
// Only another conversation closes an open task; a new snapshot of the same one (a new object) does not.
watch(
  () => JSON.stringify([props.conversation?.channel ?? "", props.conversation?.session ?? ""]),
  () => (selectedId.value = ""),
);
let lastTrigger: HTMLElement | undefined;
function openTask(task: Task, event?: MouseEvent) {
  if (busy.value) return;
  lastTrigger = event?.currentTarget as HTMLElement | undefined;
  error.value = "";
  listOpen.value = "";
  selectedId.value = task.id;
  // A running task opens on its newest step; one that ended, on what it reported.
  tab.value = !active(task) && task.result ? RESULT : "";
  follow.value = !tab.value;
  tabOpen.value = false;
}

// ---------- Tabs: each tool call in order ----------
const tabs = computed(() => steps.value.map((step, index) => ({ step, index, view: describeStep(step), icon: stepIcon(step.tool) })));
const shownStep = computed(() => (tab.value ? tabs.value.find((item) => item.step.id === tab.value) : undefined));
/** The first tab: what this run was asked to do. A task with no step yet opens on it. */
const DELEGATION = "delegation";
const delegationShown = computed(() => tab.value === DELEGATION || (!tab.value && !steps.value.length));
/** The last tab, once there is one: what the task reported. */
const RESULT = "result";
const resultShown = computed(() => tab.value === RESULT && !!selected.value?.result);
function pick(id: string) {
  tab.value = id;
  follow.value = id === steps.value.at(-1)?.id && !!selected.value && live(selected.value.status);
  tabOpen.value = true;
  pane.value?.scrollTo({ top: 0 });
}
/** Up and down move between the tabs, as in any vertical tab list; Home and End go to the first and the last. */
function moveTab(event: KeyboardEvent) {
  const buttons = [...(tabList.value?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])];
  const at = buttons.indexOf(event.target as HTMLButtonElement);
  if (at < 0) return;
  const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: buttons.length - 1 }[event.key];
  if (next === undefined || !buttons[next]) return;
  event.preventDefault();
  buttons[next].click();
  buttons[next].focus();
}
// Following, a new step becomes the open tab and is scrolled into sight; a step the user picked stays open.
watch(
  () => steps.value.at(-1)?.id,
  (last) => {
    if (!follow.value || !last) return;
    tab.value = last;
    void nextTick(() => tabList.value?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" }));
  },
);
watch(
  () => selected.value?.status,
  (status, before) => {
    // A task that ends while open stays on the step being read; one opened after it ended opens on what it reported.
    if (status && before && !live(status)) follow.value = false;
  },
);
function updateOpen(open: boolean) {
  if (open || busy.value) return;
  selectedId.value = "";
}
function restoreFocus(event: Event) {
  event.preventDefault();
  const target = lastTrigger?.isConnected ? lastTrigger : taskList.value?.querySelector<HTMLElement>("button:not(:disabled)");
  target?.focus();
}
/** Newest activity first: each group lists its tasks by last update. */
const newestFirst = (list: Task[]) => [...list].sort((a, b) => b.updatedAt - a.updatedAt);
/**
 * A task that stopped with some result unconfirmed is finished work like any other: the main conversation receives it
 * and checks what happened itself.
 */
const ended = computed(() => newestFirst(scoped.value.filter((t) => !active(t))));
/** Who is at work now comes first, each with the session it works in (user, 2026-12-18). */
const groups = computed(() => [
  { label: "正在工作", working: true, items: newestFirst(scoped.value.filter((t) => t.status === "queued" || t.status === "running")) },
  { label: "需要你处理", items: newestFirst(scoped.value.filter((t) => t.status === "waiting" && !t.continuedBy)) },
  { label: "已结束", items: ended.value },
]);
const shownGroups = computed(() => groups.value.filter((group) => group.items.length));
/**
 * Archived tasks leave the panel; the bot still finds them with task_status. The toast's 撤销 brings them back.
 */
async function archive(list: Task[], archived = true) {
  if (busy.value || !list.length) return;
  busy.value = "archive";
  const ids = new Set(list.map((task) => task.id));
  try {
    await api<{ ids: string[] }>("/yesimbot/api/v1/tasks/archive", { ids: [...ids], archived });
    if (disposed) return;
    if (archived) {
      items.value = items.value.filter((task) => !ids.has(task.id));
      if (ids.has(selectedId.value)) selectedId.value = "";
      listOpen.value = "";
      toast("已归档", "ok", undefined, { label: "撤销", run: () => void archive(list, false) });
    } else {
      items.value = [...items.value.filter((task) => !ids.has(task.id)), ...list];
      toast("已撤销");
    }
  } catch {
    if (!disposed) toast(archived ? "归档失败，请稍后重试。" : "撤销失败，请稍后重试。", "danger");
  } finally {
    busy.value = "";
  }
}
function applySnapshot(next: Snapshot) {
  items.value = next.items;
  sessions.value = Object.fromEntries((next.sessions ?? []).map((session) => [session.id, session.title]));
}
/** The title of the session a task is a round of. */
const sessionOf = (task: Task) => (task.thread ? sessions.value[task.thread] : undefined);
let disposed = false,
  stepsOf = "",
  stepsTimer: ReturnType<typeof setTimeout> | undefined,
  stepsController: AbortController | undefined;
const topic = useTopic<Snapshot>("tasks");
watch(
  () => topic.data,
  (data) => {
    if (data) {
      applySnapshot(data);
      loading.value = false;
      error.value = "";
    }
  },
  { immediate: true },
);
watch(
  () => topic.failed || topic.unavailable,
  (failed) => {
    if (failed) {
      loading.value = false;
      error.value = "暂时无法读取任务，请稍后再试。";
    }
  },
  { immediate: true },
);
const controller = new AbortController();
async function refresh() {
  loading.value = true;
  try {
    const data = await api<Snapshot>("/yesimbot/api/v1/tasks", undefined, { fresh: true, signal: controller.signal });
    if (!disposed) {
      applySnapshot(data);
      error.value = "";
    }
    return true;
  } catch {
    if (!disposed) error.value = "暂时无法读取任务，请稍后重试。";
    return false;
  } finally {
    loading.value = false;
  }
}
async function act(task: Task, action: "cancel" | "resolve-handoff") {
  if (busy.value) return;
  busy.value = task.id;
  try {
    const updated = await api<Task>("/yesimbot/api/v1/tasks/update", {
      id: task.id,
      action,
      ...(action === "resolve-handoff" ? { handoffId: task.handoff?.id } : {}),
    });
    if (disposed) return;
    items.value = items.value.map((item) => (item.id === updated.id ? updated : item));
    error.value = "";
    if (!(await refresh()) && !disposed) error.value = "操作已保存，暂时无法刷新任务列表，请稍后重试。";
  } catch (cause) {
    if (disposed) return;
    error.value =
      cause instanceof ApiError && cause.code === "task_handoff_not_ready"
        ? "请先交还电脑并确认电脑在线；若原会话已结束，此任务无法继续。"
        : cause instanceof ApiError && cause.code === "task_handoff_stale"
          ? "这次交接已结束或已更新，请刷新任务状态。"
          : "未能确认操作结果，请查看最新状态后再试。";
  } finally {
    busy.value = "";
  }
}

// ---------- Steps ----------
/**
 * What the open task did and is doing. While it runs, the steps are read again from the first one still running, and
 * only that tail is replaced.
 */
async function loadSteps() {
  clearTimeout(stepsTimer);
  const task = selected.value;
  if (!task || disposed) return;
  if (stepsOf !== task.id) {
    stepsOf = task.id;
    steps.value = [];
    stepsTotal.value = 0;
    stepsError.value = "";
  }
  const running = steps.value.findIndex((step) => step.status === "running");
  const from = running < 0 ? steps.value.length : running;
  stepsController?.abort();
  const request = (stepsController = new AbortController());
  stepsLoading.value = true;
  try {
    const data = await api<TaskStepsResponse>(`/yesimbot/api/v1/tasks/steps?id=${encodeURIComponent(task.id)}&from=${from}`, undefined, {
      fresh: true,
      signal: request.signal,
    });
    if (disposed || stepsOf !== task.id || request.signal.aborted) return;
    if (data.total < from)
      steps.value = (
        await api<TaskStepsResponse>(`/yesimbot/api/v1/tasks/steps?id=${encodeURIComponent(task.id)}`, undefined, { fresh: true, signal: request.signal })
      ).steps;
    else steps.value.splice(from, steps.value.length - from, ...data.steps);
    stepsTotal.value = Math.max(data.total, steps.value.length);
    stepsError.value = "";
  } catch {
    if (!disposed && !request.signal.aborted) stepsError.value = "暂时无法读取执行记录，稍后会再试。";
  } finally {
    if (stepsController === request) stepsLoading.value = false;
  }
  if (disposed || stepsOf !== task.id || request.signal.aborted) return;
  const current = selected.value;
  if (current?.id === task.id && (current.status === "queued" || current.status === "running" || steps.value.some((step) => step.status === "running")))
    stepsTimer = setTimeout(loadSteps, STEPS_REFRESH_MS);
}
watch(
  () => selected.value?.id,
  (id) => {
    clearTimeout(stepsTimer);
    stepsController?.abort();
    if (id) void loadSteps();
    else {
      stepsOf = "";
      steps.value = [];
      stepsTotal.value = 0;
    }
  },
);
// A status change (it ended, or started) reads the tail once more.
watch(
  () => selected.value?.status,
  (status, before) => {
    if (status && before && status !== before) void loadSteps();
  },
);

onBeforeUnmount(() => {
  disposed = true;
  controller.abort();
  clearTimeout(stepsTimer);
  stepsController?.abort();
});
</script>
<style scoped>
@reference "../styles/app.css";

/* UI-EXCEPTION task-window: one task's window, its tool calls as tabs left and the open one right, like 设置. */
/* The title runs across the window, the buttons at its end; under it the list and the pane start on one line. */
.task-layout {
  display: grid;
  grid-template-columns: 280px minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr) auto;
  height: 100%;
  min-height: 0;
}
.task-side {
  grid-row: 2 / -1;
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 0 12px 12px;
  background: var(--sidebar);
  border-right: 1px solid var(--group-line);
}
.task-head {
  grid-column: 1 / -1;
  display: grid;
  gap: 4px;
  /* Clear of the window's buttons in the corner. */
  padding: 24px 112px 16px 24px;
  background: var(--sidebar);
}
.task-title {
  display: -webkit-box;
  overflow: hidden;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  letter-spacing: -0.01em;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.task-meta {
  color: var(--text-3);
  font-size: 14px;
}
.task-tabs {
  display: grid;
  align-content: start;
  gap: 4px;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.task-tab {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  min-width: 0;
  padding: 8px 12px;
  border-radius: 12px;
  color: var(--text-2);
  text-align: left;
  transition:
    background-color var(--t-fast) ease,
    color var(--t-fast) ease;
}
.task-tab:hover {
  background: var(--group);
  color: var(--text);
}
.task-tab[aria-selected="true"] {
  background: var(--group-hover);
  color: var(--text);
}
.task-tab:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
}
.tab-icon {
  display: grid;
  flex: none;
  place-items: center;
  width: 18px;
  height: 20px;
}
.task-tab[aria-selected="true"] .tab-icon,
.task-tab.running .tab-icon {
  @apply text-primary;
}
.task-tab.failed .tab-icon {
  @apply text-destructive;
}
.tab-text {
  display: grid;
  min-width: 0;
  font-size: 14px;
  line-height: 20px;
}
.tab-text strong {
  font-weight: 500;
}
.task-tab[aria-selected="true"] .tab-text strong {
  font-weight: 600;
}
.tab-line {
  overflow: hidden;
  color: var(--text-3);
  font-size: 14px;
  line-height: 18px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tab-line.mono {
  font-family: var(--mono);
}
.tab-note {
  padding: 8px 12px;
  color: var(--text-3);
  font-size: 14px;
}
/* Clear of the archive button beside the close button, which the first lines would run under. */
.task-pane {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  gap: 20px;
  min-width: 0;
  min-height: 0;
  grid-area: 2 / 2;
  /* The first line level with the list's first. */
  padding: 8px 32px 32px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.bar-note {
  flex-basis: 100%;
  font-size: 14px;
  line-height: 1.6;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.task-bar {
  display: flex;
  flex-wrap: wrap;
  grid-area: 3 / 2;
  align-items: flex-end;
  gap: 8px;
  padding: 12px 32px;
  border-top: 1px solid var(--group-line);
}
.task-back {
  display: none;
  justify-self: start;
}
@media (max-width: 760px) {
  /* Phones: the list fills the window; a tab opens over it with 返回. */
  .task-layout {
    grid-template-columns: minmax(0, 1fr);
  }
  .task-side {
    border-right: 0;
  }
  .task-pane {
    grid-area: 2 / 1;
  }
  .task-head {
    padding: 20px 96px 12px 24px;
  }
  .task-bar {
    grid-area: 3 / 1;
    padding: 12px 16px;
  }
  .task-layout.tab-open .task-head,
  .task-layout.tab-open .task-side,
  .task-layout:not(.tab-open) .task-pane {
    display: none;
  }
  .task-pane {
    padding: 16px;
  }
  .task-back {
    display: inline-flex;
  }
}
/* A row as in a plain list: the state as a bare mark at the title's line, no disc. */
.plain-row {
  align-items: flex-start;
  gap: 4px;
}
/* The glyph's 24px box at the title's line, its drawing flush with the labels. */
.plain-icon {
  @apply text-muted-foreground;
  display: grid;
  flex: none;
  place-items: center;
  width: 24px;
  height: 20px;
  margin-left: -4px;
}
</style>
