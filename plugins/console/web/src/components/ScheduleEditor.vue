<template>
  <form class="schedule-editor" @submit.prevent="save">
    <label v-if="!form.groupId && (task.platform === 'onebot' || (task.platform === 'web' && task.type === 'direct'))" class="field"
      >任务用途<PickerMenu v-model="form.purpose" field :options="PURPOSE_OPTIONS" :disabled="busy"
    /></label>
    <label class="field">任务标题<Input v-model="form.title" required maxlength="120" :disabled="busy" /></label>
    <div class="plan-fields">
      <label class="field"
        >执行计划
        <PickerMenu
          v-model="form.mode"
          field
          :options="form.purpose === 'heartbeat' ? MODE_OPTIONS.filter((option) => option.value !== 'once') : MODE_OPTIONS"
          :disabled="busy || terminal"
        />
      </label>
      <!-- Site pickers instead of the browser's time and date inputs: same height and look as every other field. -->
      <label v-if="form.mode === 'once'" class="field"
        >日期<PickerMenu v-model="onceDate" field :options="dateOptions" placeholder="选择日期" required :disabled="busy || terminal"
      /></label>
      <div v-if="form.mode !== 'cron'" class="field" role="group" aria-label="时间">
        <span>时间</span>
        <span class="time-pick"
          ><PickerMenu v-model="hour" field label="时" :options="HOUR_OPTIONS" :disabled="busy || terminal" /><span class="colon" aria-hidden="true">:</span
          ><PickerMenu v-model="minute" field label="分" :options="MINUTE_OPTIONS" :disabled="busy || terminal"
        /></span>
      </div>
      <label v-else class="field">Cron 表达式<Input v-model="form.cron" required maxlength="200" :disabled="busy || terminal" placeholder="0 9 * * *" /></label>
      <label class="field">时区<PickerMenu v-model="form.timeZone" field :options="ZONE_OPTIONS" :disabled="busy || terminal" /></label>
    </div>
    <div v-if="form.purpose === 'task' && form.mode !== 'once'" class="field">
      <span class="flex items-center gap-1"
        ><label for="schedule-watch">检查命令</label
        ><HelpTip label="检查命令" text="到时间先运行这条命令，输出和上次一样就不执行任务，也不用模型；输出变了或命令出错才执行。留空则每次都执行。"
      /></span>
      <Textarea id="schedule-watch" v-model="form.watch" class="font-mono" maxlength="4000" rows="2" :disabled="busy"></Textarea>
    </div>
    <label class="field">任务内容<Textarea v-model="form.prompt" required maxlength="16000" rows="8" :disabled="busy"></Textarea></label>
    <label v-if="agentOptions.length > 1" class="field">负责的 Bot<PickerMenu v-model="form.agent" field :options="agentOptions" :disabled="busy" /></label>
    <label v-if="groupOptions.length > 1" class="field">所属会话<PickerMenu v-model="form.groupId" field :options="groupOptions" :disabled="busy" /></label>
    <!-- A 子 bot and a group's member work in the background, so their schedule has no other way to run. -->
    <label v-if="!form.agent && !form.groupId" class="field"
      >{{ form.purpose === "heartbeat" ? "心跳方式" : "发送方式"
      }}<PickerMenu v-model="form.delivery" field :options="form.purpose === 'heartbeat' ? HEARTBEAT_DELIVERY_OPTIONS : DELIVERY_OPTIONS" :disabled="busy"
    /></label>
    <DialogFooter>
      <Button type="button" variant="outline" :disabled="busy" @click="cancel">取消</Button
      ><Button type="submit" variant="default" :disabled="busy || !dirty">{{ busy ? "保存中…" : "保存" }}</Button>
    </DialogFooter>
  </form>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";

import type { BotsSnapshot } from "../../../src/shared/agents";
import type { ScheduledTask } from "../../../src/shared/schedules";
import { api, ApiError } from "../lib/api";
import { trackEditor } from "../lib/editor-guard";
import type { PickerOption } from "../lib/picker";
import { wallInstant, wallTime } from "../lib/schedule-runs";
import { toastErrors } from "../lib/toast";
import { useTopic } from "../lib/use-topic";
import HelpTip from "./HelpTip.vue";
import PickerMenu from "./PickerMenu.vue";
import { Button } from "./ui/button";
import { DialogFooter } from "./ui/dialog";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

const props = defineProps<{ task: ScheduledTask }>();
const PURPOSE_OPTIONS: PickerOption[] = [
  { value: "task", label: "定时任务" },
  { value: "heartbeat", label: "心跳检查" },
];
const MODE_OPTIONS: PickerOption[] = [
  { value: "daily", label: "每天" },
  { value: "once", label: "仅一次" },
  { value: "cron", label: "自定义周期" },
];
const DELIVERY_OPTIONS: PickerOption<ScheduledTask["delivery"]>[] = [
  { value: "channel", label: "发送到所属会话" },
  { value: "silent", label: "后台执行" },
];
// Silent runs in the background on the task model; the conversation's bot hears only what is worth telling.
const HEARTBEAT_DELIVERY_OPTIONS: PickerOption<ScheduledTask["delivery"]>[] = [
  { value: "silent", label: "静默" },
  { value: "channel", label: "在对话中唤醒" },
];
const agents = useTopic<BotsSnapshot>("agents");
/** The main bot by name, which a group's schedule names like any member; elsewhere no name means the main bot. */
const mainName = computed(() => (agents.data?.items ?? []).find((item) => item.main)?.name ?? "");
const groupOfMain = () => !!props.task.groupId && !!mainName.value && props.task.agent === mainName.value;
/** The conversation's own bot first; a 子 bot that is gone stays listed as what the schedule is set to. */
const agentOptions = computed((): PickerOption[] => {
  const names = (agents.data?.items ?? []).filter((item) => !item.main).map((item) => item.name);
  const current = props.task.agent && !names.includes(props.task.agent) && !groupOfMain() ? [props.task.agent] : [];
  return [{ value: "", label: "主 Bot" }, ...[...names, ...current].map((name) => ({ value: name, label: name }))];
});
const two = (value: number) => String(value).padStart(2, "0");
const HOUR_OPTIONS: PickerOption[] = Array.from({ length: 24 }, (_, hour) => ({ value: two(hour), label: two(hour) }));
const MINUTE_OPTIONS: PickerOption[] = Array.from({ length: 60 }, (_, minute) => ({ value: two(minute), label: two(minute) }));
const ZONE_OPTIONS: PickerOption[] = [...new Set([props.task.timeZone, ...Intl.supportedValuesOf("timeZone")])].map((zone) => ({ value: zone, label: zone }));
const emit = defineEmits<{ saved: [task?: ScheduledTask]; cancel: [] }>();
const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(props.task.cron ?? "");
const form = reactive({
  purpose: props.task.purpose ?? "task",
  title: props.task.title,
  prompt: props.task.prompt,
  watch: props.task.watch?.command ?? "",
  agent: groupOfMain() ? "" : (props.task.agent ?? ""),
  groupId: props.task.groupId ?? "",
  delivery: props.task.delivery,
  mode: props.task.kind === "once" ? "once" : daily ? "daily" : "cron",
  time: daily ? `${daily[2].padStart(2, "0")}:${daily[1].padStart(2, "0")}` : "09:00",
  at: props.task.at ? wallTime(Date.parse(props.task.at), props.task.timeZone) : "",
  cron: props.task.cron ?? "0 9 * * *",
  timeZone: props.task.timeZone,
});
const inCharge = computed(() => form.agent || mainName.value);
/** The private chat first, then the groups the bot in charge is in; a heartbeat belongs to the conversation. */
const groupOptions = computed((): PickerOption[] => {
  if (props.task.platform !== "web" || !inCharge.value || form.purpose === "heartbeat") return [];
  const joined = (agents.data?.groups ?? []).filter((group) => group.members.includes(inCharge.value) || group.id === props.task.groupId);
  return [{ value: "", label: "单聊" }, ...joined.map((group) => ({ value: group.id, label: `# ${group.title}` }))];
});
// Another bot may not be in the chosen group. Nothing is dropped before the groups are known.
watch(
  () => form.agent,
  () => {
    if (agents.data && !agents.data.groups.some((group) => group.id === form.groupId && group.members.includes(inCharge.value))) form.groupId = "";
  },
);
watch(
  () => form.purpose,
  (purpose) => {
    if (purpose === "heartbeat" && form.mode === "once") {
      form.mode = "cron";
      form.cron = "*/30 * * * *";
    }
  },
);
/** 每天 keeps `time` (HH:MM); 仅一次 keeps `at` (YYYY-MM-DDTHH:MM in `timeZone`). The pickers read and write their parts. */
const clock = () => (form.mode === "once" ? form.at.slice(11, 16) || "09:00" : form.time);
function setClock(hour: string, minute: string) {
  if (form.mode === "once") form.at = `${onceDate.value || zoneDay(0)}T${hour}:${minute}`;
  else form.time = `${hour}:${minute}`;
}
const hour = computed({ get: () => clock().slice(0, 2), set: (value: string) => setClock(value, clock().slice(3, 5)) });
const minute = computed({ get: () => clock().slice(3, 5), set: (value: string) => setClock(clock().slice(0, 2), value) });
const onceDate = computed({
  get: () => form.at.slice(0, 10),
  set: (day: string) => (form.at = `${day}T${form.at.slice(11, 16) || "09:00"}`),
});
/** A calendar day in the plan's zone, `offset` days from today, as YYYY-MM-DD. */
function zoneDay(offset: number) {
  const today = Date.parse(`${wallTime(Date.now(), form.timeZone).slice(0, 10)}T00:00:00Z`);
  return new Date(today + offset * 86400_000).toISOString().slice(0, 10);
}
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
/** The next 180 days, plus the task's own date when it lies outside them. */
const dateOptions = computed<PickerOption[]>(() => {
  const days = Array.from({ length: 180 }, (_, offset) => zoneDay(offset));
  if (onceDate.value && !days.includes(onceDate.value)) days.unshift(onceDate.value);
  const today = zoneDay(0);
  return days.map((day) => {
    const date = new Date(`${day}T00:00:00Z`);
    const relative = day === today ? "今天 · " : day === zoneDay(1) ? "明天 · " : "";
    const year = day.slice(0, 4) !== today.slice(0, 4) ? `${day.slice(0, 4)} 年` : undefined;
    return {
      value: day,
      label: `${relative}${date.getUTCMonth() + 1} 月 ${date.getUTCDate()} 日 周${WEEKDAYS[date.getUTCDay()]}`,
      note: day < today ? "已过" : year,
    };
  });
});
const original = JSON.stringify(form);
const originalRule = JSON.stringify([form.mode, form.time, form.at, form.cron, form.timeZone]);
const dirty = computed(() => JSON.stringify(form) !== original);
const terminal = props.task.state === "completed" || props.task.state === "cancelled";
const busy = ref(false);
const error = ref("");
toastErrors(error, () => (error.value = ""), busy);
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
});

function patch(): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  for (const key of ["title", "prompt"] as const) if (form[key] !== props.task[key]) changes[key] = form[key];
  const agent = form.groupId ? inCharge.value : form.agent;
  if (agent !== (props.task.agent ?? "")) changes.agent = agent;
  if (form.groupId !== (props.task.groupId ?? "")) changes.groupId = form.groupId;
  if (!agent && form.delivery !== props.task.delivery) changes.delivery = form.delivery;
  if (form.purpose !== (props.task.purpose ?? "task")) changes.purpose = form.purpose;
  // A heartbeat and a one-time task have none.
  const watch = form.purpose === "task" && form.mode !== "once" ? form.watch.trim() : "";
  if (watch !== (props.task.watch?.command ?? "")) changes.watch = watch;
  if (!terminal && JSON.stringify([form.mode, form.time, form.at, form.cron, form.timeZone]) !== originalRule) {
    if (form.timeZone !== props.task.timeZone) changes.timeZone = form.timeZone;
    if (form.mode === "once") {
      const at = wallInstant(form.at, form.timeZone);
      if (props.task.kind !== "once" || Date.parse(at) !== Date.parse(props.task.at ?? "")) Object.assign(changes, { kind: "once", at });
    } else {
      const parts = form.time.split(":");
      const cron = form.mode === "daily" ? `${Number(parts[1])} ${Number(parts[0])} * * *` : form.cron.trim();
      if (props.task.kind !== "cron" || cron !== props.task.cron) Object.assign(changes, { kind: "cron", cron });
    }
  }
  return changes;
}
trackEditor(
  () => dirty.value,
  () => busy.value,
);
async function save() {
  if (busy.value || !dirty.value) return;
  const changes = patch();
  if (!Object.keys(changes).length) {
    emit("cancel");
    return;
  }
  busy.value = true;
  error.value = "";
  try {
    const result = await api<{ ok: boolean; task?: ScheduledTask }>("/yesimbot/api/v1/schedules/update", {
      id: props.task.id,
      revision: props.task.revision,
      patch: changes,
    });
    if (result?.ok !== true) throw new Error("unconfirmed");
    if (!disposed) emit("saved", result.task);
  } catch (cause) {
    if (disposed) return;
    error.value =
      cause instanceof ApiError && cause.code === "schedule_changed"
        ? "任务已被修改或触发，请取消编辑并刷新后重试。"
        : cause instanceof ApiError && cause.status === 400
          ? "请检查任务内容与执行时间：内容不能为空，一次性任务需设为未来时间，重复任务的间隔不能短于定时任务设置里的最短间隔。"
          : "保存未能确认，请刷新列表检查后重试。";
  } finally {
    if (!disposed) busy.value = false;
  }
}
/** 取消 and closing the dialog drop the edits without asking (user, 2026-11-16); only a save in flight keeps them. */
async function cancel() {
  if (busy.value || disposed) return;
  emit("cancel");
}
defineExpose({ cancel });
</script>

<style scoped>
@reference "../styles/app.css";

.schedule-editor {
  display: grid;
  gap: 16px;
  margin-top: 16px;
}
.plan-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 12px;
}
.time-pick {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 8px;
}
.colon {
  @apply text-muted-foreground font-semibold;
}
.schedule-editor .muted {
  @apply text-xs;
}
</style>
