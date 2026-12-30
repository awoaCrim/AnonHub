<template>
  <BotEditorWindow
    v-if="draft"
    v-model:tab="tab"
    :open="open"
    :title="bot ? bot.title || bot.name : '新建子 Bot'"
    :tabs="tabs"
    :busy="busy"
    :creating="!bot"
    @close="emit('close')"
    @save="save"
    @reset="reset"
    @avatar="setAvatar"
  >
    <template v-if="bot" #avatar><SubBotAvatar :name="draft.name" :look="look" :avatar="avatar" :engine="draft.engine" style="--avatar-size: 28px" /></template>
    <template v-if="bot" #looks="{ upload }"><BotLookPicker :look="look" :avatar="avatar" :engine="draft.engine" @pick="setLook" @upload="upload" /></template>
    <template v-if="bot" #actions>
      <Button
        variant="ghost"
        size="icon-sm"
        class="rounded-full text-destructive hover:text-destructive"
        aria-label="删除 Bot"
        title="删除 Bot"
        :disabled="busy"
        @click="remove"
        ><Trash2
      /></Button>
    </template>
    <div v-show="tab === 'config'" class="grid min-h-0 content-start gap-6 overflow-y-auto px-5 py-4">
      <label class="field"><span class="field-name">岗位</span><Input v-model="title" maxlength="20" placeholder="服务器运维" /></label>
      <div class="field">
        <span class="field-name">类型</span>
        <PickerMenu v-if="!bot" field label="类型" :model-value="draft.engine ?? 'pi'" :options="engineOptions" @update:model-value="setEngine" />
        <span v-else class="text-sm">{{ ENGINES[draft.engine ?? "pi"] }}</span>
      </div>
      <div v-if="models.length > 1 && !draft.engine" class="field">
        <span class="field-name">默认模型</span>
        <PickerMenu field label="默认模型" :model-value="model" :options="modelOptions" @update:model-value="draft.model = $event" />
      </div>
      <div v-if="!draft.engine" class="field">
        <span class="field-name flex items-center">温度<HelpTip label="温度" text="越高越随意，越低越稳定" /></span>
        <Input v-model="temperature" inputmode="decimal" placeholder="跟随模型" aria-label="温度" :aria-invalid="wrongTemperature" />
        <p v-if="wrongTemperature" class="m-0 text-sm text-destructive" role="alert">温度须在 0 到 2 之间。</p>
      </div>
      <div class="field">
        <span class="field-name">电脑</span>
        <PickerMenu
          field
          label="电脑"
          :model-value="draft.computer ?? ''"
          :options="computerOptions"
          @update:model-value="draft.computer = $event || undefined"
        />
      </div>
      <label v-if="draft.computer || draft.engine" class="field">
        <span class="field-name">工作目录</span>
        <Input v-model="workspace" maxlength="500" placeholder="/home/me/project" class="font-mono" />
      </label>
      <div class="flex min-h-10 items-center justify-between gap-4">
        <span class="field-name flex items-center"
          >全实例共用<HelpTip label="全实例共用" text="开启后所有会话（包括群里的人）都能派活给它，用的是它的工具、电脑和账号"
        /></span>
        <Switch :model-value="!!draft.shared" aria-label="全实例共用" @update:model-value="draft.shared = $event === true ? true : undefined" />
      </div>
      <div v-if="!draft.engine" class="field">
        <span class="field-name">工具</span>
        <ToggleGroup v-model="toolSelection" type="multiple" variant="outline" size="sm" :spacing="2" class="flex-wrap justify-start" aria-label="工具">
          <ToggleGroupItem :value="ALL_TOOLS" class="px-3 text-xs">全部</ToggleGroupItem>
          <ToggleGroupItem
            v-for="tool in toolChoices"
            :key="tool"
            :value="tool"
            class="px-3 font-mono text-xs"
            :class="{ 'text-muted-foreground line-through': unknown.has(tool) }"
            :title="unknown.has(tool) ? '已不存在' : undefined"
            >{{ tool.endsWith("-*") ? tool.slice(0, -2) : tool }}</ToggleGroupItem
          >
        </ToggleGroup>
      </div>
    </div>
    <textarea v-show="tab === 'persona'" v-model="draft.persona" class="bot-text" maxlength="16000" spellcheck="false" aria-label="人设"></textarea>
    <label v-if="!bot" v-show="tab === 'duty'" class="field px-5 pt-4"><span class="field-name">名字</span><Input v-model="draft.name" maxlength="40" /></label>
    <label v-if="!bot" v-show="tab === 'duty'" class="field-name px-5 pt-6" :for="dutyId">职责</label>
    <textarea
      :id="dutyId"
      v-show="tab === 'duty'"
      v-model="draft.duty"
      class="bot-text"
      :class="{ boxed: !bot }"
      spellcheck="false"
      aria-label="职责"
    ></textarea>
    <textarea v-show="tab === 'lessons'" v-model="draft.lessons" class="bot-text" spellcheck="false" aria-label="经验"></textarea>
  </BotEditorWindow>
</template>
<script setup lang="ts">
import type { BotLook } from "@yesimbot/contracts/bot-looks";
import { ROLE_CARD_PICTURE_MAX_BYTES } from "@yesimbot/contracts/role-cards";
import { Trash2 } from "reicon-vue";
import { computed, ref, useId, watch } from "vue";

import type { BotView, SubBotRequest } from "../../../src/shared/agents";
import { api, ApiError } from "../lib/api";
import { isComputerDevice } from "../lib/devices";
import { confirmDialog } from "../lib/dialog";
import type { PickerOption } from "../lib/picker";
import { toast, toastErrors } from "../lib/toast";
import type { ComputerView } from "../lib/use-computers";
import BotEditorWindow from "./BotEditorWindow.vue";
import BotLookPicker from "./BotLookPicker.vue";
import HelpTip from "./HelpTip.vue";
import PickerMenu from "./PickerMenu.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Switch } from "./ui/switch";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";

/**
 * What one 子 bot is made of: 职责 what it is responsible for (its AGENTS.md), 人设 its persona (SOUL.md), 经验 what its
 * tasks learned, which it rewrites itself (MEMORY.md), 配置 what is no text: its post, the computer and the tools.
 * Nothing is written until 保存; without `bot` it makes a new one.
 */
const props = defineProps<{ open: boolean; bot?: BotView; names: string[]; tools: string[]; models: string[]; computers: ComputerView[] }>();
const emit = defineEmits<{ close: []; removed: [] }>();
type Tab = "config" | "persona" | "duty" | "lessons";
const ERRORS: Record<string, string> = {
  task_agent_config_required: "要写明职责。",
  task_agent_model_required: "要选择默认模型。",
  task_model_not_allowed: "此模型已不可用，请重新选择。",
  task_agent_name_taken: "已经有这个名字的 Bot。",
  task_agent_limit: "Bot 已经太多了。",
  task_agent_computer_unknown: "这台电脑已经不在了，请重新选择。",
  task_agent_workspace_required: "Claude Code / Codex / Muse 要选电脑并填工作目录。",
  task_agent_engine_fixed: "Bot 的类型建好后不能改。",
};
/** What runs a 子 bot's work: pi here, or that CLI on its computer. Chosen when it is made. */
const ENGINES = { pi: "pi", claude: "Claude Code", codex: "Codex", muse: "Muse" } as const;
const engineOptions: PickerOption[] = Object.entries(ENGINES).map(([value, label]) => ({ value, label }));
function setEngine(value: string) {
  if (!draft.value) return;
  draft.value.engine = value === "claude" || value === "codex" || value === "muse" ? value : undefined;
}
/** Its post as typed; blank is none. */
const title = computed({
  get: () => draft.value?.title ?? "",
  set: (value: string) => {
    if (draft.value) draft.value.title = value.trim() ? value : undefined;
  },
});
/** Its workspace as typed; blank is none. */
const workspace = computed({
  get: () => draft.value?.workspace ?? "",
  set: (value: string) => {
    if (draft.value) draft.value.workspace = value.trim() ? value : undefined;
  },
});
/** Its temperature as typed, read as a number only where it is used; blank follows its model. */
const temperature = ref("");
const typedTemperature = computed(() => (temperature.value.trim() ? Number(temperature.value) : undefined));
const wrongTemperature = computed(() => {
  const value = draft.value?.engine ? undefined : typedTemperature.value;
  return value !== undefined && !(value >= 0 && value <= 2);
});
const dutyId = useId();
const tab = ref<Tab>("duty");
const draft = ref<BotView>();
const avatar = ref<string>();
const look = ref<BotView["look"]>();
const busy = ref(false),
  error = ref("");
toastErrors(error, () => (error.value = ""), busy);
const tabs = computed((): { id: Tab; label: string; dirty: boolean }[] =>
  [
    { id: "duty" as const, label: "职责" },
    { id: "persona" as const, label: "人设" },
    ...(props.bot ? [{ id: "lessons" as const, label: "经验" }] : []),
    { id: "config" as const, label: "配置" },
  ].map((item) => ({ ...item, dirty: dirty(item.id) })),
);
const blank = (): BotView => ({ name: "", duty: "", persona: "", tools: [], lessons: "", updatedAt: 0 });
function reset() {
  draft.value = props.bot ? { ...props.bot, tools: [...props.bot.tools] } : blank();
  temperature.value = String(props.bot?.temperature ?? "");
  error.value = "";
}
// Two sources, compared one by one: a new snapshot of the same bot (its sessions, its own lessons) changes neither.
watch(
  [() => props.open, () => props.bot?.name],
  ([open]) => {
    if (!open) return;
    reset();
    avatar.value = props.bot?.avatar;
    look.value = props.bot?.look;
    tab.value = "duty";
  },
  { immediate: true },
);
const saved = computed(() => props.bot ?? blank());
function dirty(id: Tab): boolean {
  const now = draft.value;
  if (!now) return false;
  if (id === "config")
    return (
      (now.title ?? "").trim() !== (saved.value.title ?? "") ||
      (now.engine ?? "") !== (saved.value.engine ?? "") ||
      (now.computer ?? "") !== (saved.value.computer ?? "") ||
      (now.workspace ?? "").trim() !== (saved.value.workspace ?? "") ||
      now.model !== saved.value.model ||
      typedTemperature.value !== saved.value.temperature ||
      !!now.shared !== !!saved.value.shared ||
      now.tools.join("\n") !== saved.value.tools.join("\n")
    );
  return now[id] !== saved.value[id] || (id === "duty" && now.name !== saved.value.name);
}
/** What its work runs on now: its own choice while that is offered, else the first; a new bot has to choose. */
const model = computed(() => (draft.value?.model && props.models.includes(draft.value.model) ? draft.value.model : props.bot ? (props.models[0] ?? "") : ""));
const modelOptions = computed((): PickerOption[] => props.models.map((value) => ({ value, label: value })));
/** What still keeps it from being saved, and where that is set. A 子 bot without a duty can do nothing; one without tools has them all. */
function missing(now: BotView): { tab: Tab; text: string } | undefined {
  if (!now.name.trim()) return { tab: "duty", text: "还没有写名字。" };
  if (!now.duty.trim()) return { tab: "duty", text: "还没有写职责。" };
  // A CLI works in a directory of its computer, with its own model.
  if (now.engine && !now.computer) return { tab: "config", text: "还没有选择电脑。" };
  if (now.engine && !now.workspace?.trim()) return { tab: "config", text: "还没有写工作目录。" };
  if (!now.engine && !props.bot && props.models.length > 1 && !model.value) return { tab: "config", text: "还没有选择默认模型。" };
  if (wrongTemperature.value) return { tab: "config", text: "温度须在 0 到 2 之间。" };
}
/** A tool the bot was given that is no longer declared stays listed, so it can be taken away. */
const toolChoices = computed(() => [...new Set([...props.tools, ...(draft.value?.tools ?? [])])]);
/** Tools it was given that are gone: shown struck through, so they can be taken away. */
const unknown = computed(() => new Set(props.bot?.unknownTools ?? []));
/** No tool picked is every tool: 全部 is on then, and picking it clears the others. */
const ALL_TOOLS = "*";
const toolSelection = computed({
  get: () => (draft.value?.tools.length ? draft.value.tools : [ALL_TOOLS]),
  set: (next: string[]) => {
    if (!draft.value) return;
    const all = next.includes(ALL_TOOLS) && draft.value.tools.length > 0;
    draft.value.tools = all ? [] : next.filter((tool) => tool !== ALL_TOOLS);
  },
});
const computerOptions = computed((): PickerOption[] => [
  ...(draft.value?.engine ? [] : [{ value: "", label: "不使用" }]),
  // A device that only stores files is no computer to work on.
  ...props.computers.filter(isComputerDevice).map((device) => ({ value: device.deviceId, label: device.name })),
  // Its computer is gone from the list: still shown as what it is set to.
  ...(draft.value?.computer && !props.computers.some((device) => device.deviceId === draft.value!.computer)
    ? [{ value: draft.value.computer, label: "已移除的电脑", disabled: true }]
    : []),
]);

async function send(request: SubBotRequest): Promise<boolean> {
  busy.value = true;
  try {
    await api("/yesimbot/api/v1/agents", request);
    error.value = "";
    return true;
  } catch (cause) {
    error.value = (cause instanceof ApiError && ERRORS[cause.code]) || "没有保存，请重试。";
    return false;
  } finally {
    busy.value = false;
  }
}

async function save() {
  const now = draft.value;
  if (!now) return;
  const lacks = missing(now);
  if (lacks) {
    tab.value = lacks.tab;
    error.value = lacks.text;
    return;
  }
  const name = now.name.trim();
  if (!props.bot && props.names.includes(name)) {
    error.value = "已经有这个名字的 Bot。";
    return;
  }
  const request: SubBotRequest = {
    name,
    ...(dirty("duty") ? { duty: now.duty } : {}),
    ...(dirty("persona") ? { persona: now.persona } : {}),
    ...(dirty("config")
      ? {
          ...((now.title ?? "").trim() !== (saved.value.title ?? "") ? { title: (now.title ?? "").trim() } : {}),
          tools: now.tools,
          // Only when changed: a computer that is gone since refuses nothing else.
          ...((now.computer ?? "") !== (saved.value.computer ?? "") ? { computer: now.computer ?? null } : {}),
          ...((now.workspace ?? "").trim() !== (saved.value.workspace ?? "") ? { workspace: now.workspace?.trim() || null } : {}),
          ...(!props.bot && now.engine ? { engine: now.engine } : {}),
          ...(now.model !== saved.value.model ? { model: now.model } : {}),
          ...(typedTemperature.value !== saved.value.temperature ? { temperature: typedTemperature.value ?? null } : {}),
          ...(!!now.shared !== !!saved.value.shared ? { shared: !!now.shared } : {}),
        }
      : {}),
    ...(props.bot && dirty("lessons") ? { lessons: now.lessons } : {}),
  };
  if (!(await send(request))) return;
  toast(props.bot ? "已保存" : "已创建");
  emit("close");
}

async function remove() {
  const bot = props.bot;
  if (!bot || !(await confirmDialog({ title: `删除「${bot.name}」？`, confirmLabel: "删除", danger: true }))) return;
  if (!(await send({ name: bot.name, remove: true }))) return;
  toast("已删除");
  emit("close");
  emit("removed");
}

/** What it looks like is set at once, apart from 保存; a character takes the picture's place. */
async function setLook(next: BotLook | null) {
  if (!props.bot || !(await send({ name: props.bot.name, look: next }))) return;
  look.value = next ?? undefined;
  avatar.value = undefined;
}
async function setAvatar(picture: File) {
  const bot = props.bot;
  if (!bot) return;
  const refused = "图片须为 PNG、JPEG 或 WebP，且不超过 20 MB。";
  if (picture.size > ROLE_CARD_PICTURE_MAX_BYTES) {
    error.value = refused;
    return;
  }
  busy.value = true;
  try {
    const result = await api<BotView>(`/yesimbot/api/v1/agents/avatar?name=${encodeURIComponent(bot.name)}`, undefined, {
      rawBody: picture,
    });
    avatar.value = result.avatar;
    error.value = "";
    toast("已保存");
  } catch (cause) {
    error.value = cause instanceof ApiError && cause.code === "invalid_avatar" ? refused : "没有保存，请重试。";
  } finally {
    busy.value = false;
  }
}
</script>
<style scoped>
@reference "../styles/app.css";
.field {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.field-name {
  @apply text-sm font-medium;
}
/* Beside the name's field it is one as well. */
.boxed {
  @apply border-input rounded-md border;
  width: auto;
  margin: 8px 20px 16px;
  padding: 12px;
}
</style>
