<template>
  <Dialog :open="open" @update:open="!$event && emit('close')">
    <DialogContent v-if="draft" class="flex h-[min(520px,88dvh)] flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-[680px]" :aria-describedby="undefined">
      <DialogHeader class="editor-bar flex-row items-center gap-3 border-b pr-14 text-left">
        <button v-if="bot" type="button" class="shrink-0 rounded-full" aria-label="更换头像" :disabled="busy" @click="pictureInput?.click()">
          <SubBotAvatar :name="draft.name" :avatar="avatar" style="--avatar-size: 28px" />
        </button>
        <DialogTitle class="min-w-0 truncate text-sm font-semibold leading-normal">{{ bot ? bot.name : "新建子 Bot" }}</DialogTitle>
        <input
          ref="pictureInput"
          class="sr-only"
          tabindex="-1"
          type="file"
          accept="image/png,image/jpeg,image/webp"
          aria-label="选择头像"
          @change="pickAvatar"
        />
      </DialogHeader>
      <div class="file-tabs" role="tablist" aria-label="子 Bot 的文件">
        <button
          v-for="item in tabs"
          :key="item.id"
          type="button"
          role="tab"
          class="file-tab"
          :class="{ active: tab === item.id }"
          :aria-selected="tab === item.id"
          @click="tab = item.id"
        >
          <component :is="item.id === 'config' ? Settings : FileText" class="size-3.5 shrink-0" />
          <span :class="{ 'font-mono': item.id !== 'config' }">{{ item.label }}</span>
          <span v-if="item.note" class="font-sans text-[11px] text-muted-foreground">{{ item.note }}</span>
          <span v-if="dirty(item.id)" class="size-1 rounded-full bg-primary" role="img" aria-label="未保存"></span>
        </button>
      </div>
      <Alert v-if="error" variant="destructive" role="alert" class="mx-5 mt-4 w-auto">{{ error }}</Alert>
      <div class="flex min-h-0 flex-1 flex-col">
        <div v-show="tab === 'config'" class="grid min-h-0 gap-6 overflow-y-auto px-5 py-4">
          <label v-if="!bot" class="field"><span class="field-name">名字</span><Input v-model="draft.name" maxlength="40" /></label>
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
          <div class="field">
            <span class="field-name">工具</span>
            <ToggleGroup v-model="draft.tools" type="multiple" variant="outline" size="sm" :spacing="2" class="flex-wrap justify-start" aria-label="工具">
              <ToggleGroupItem v-for="tool in toolChoices" :key="tool" :value="tool" class="px-3 font-mono text-xs">{{ tool }}</ToggleGroupItem>
            </ToggleGroup>
          </div>
          <div v-if="bot" class="flex items-center gap-2">
            <Button v-if="avatar" type="button" variant="outline" size="sm" :disabled="busy" @click="setAvatar(null)">移除头像</Button>
            <Button variant="ghost" size="sm" class="text-destructive" :disabled="busy" @click="remove">删除</Button>
          </div>
        </div>
        <textarea v-show="tab === 'persona'" v-model="draft.persona" class="file-text" maxlength="4000" spellcheck="false" aria-label="SOUL.md"></textarea>
        <textarea v-show="tab === 'duty'" v-model="draft.duty" class="file-text" maxlength="500" spellcheck="false" aria-label="AGENTS.md"></textarea>
        <textarea v-show="tab === 'lessons'" v-model="draft.lessons" class="file-text" maxlength="4000" spellcheck="false" aria-label="MEMORY.md"></textarea>
      </div>
      <div class="editor-bar flex items-center gap-2 border-t">
        <span class="mr-auto truncate font-mono text-[11px] text-muted-foreground">{{ meta }}</span>
        <Button v-if="bot" variant="ghost" size="sm" class="text-muted-foreground" :disabled="busy || !changed" @click="reset">重置</Button>
        <Button size="sm" :disabled="busy || !changed || !valid" @click="save">{{ bot ? "保存" : "创建" }}</Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
<script setup lang="ts">
import type { DeviceView } from "@yesimbot/contracts";
import { ROLE_CARD_PICTURE_MAX_BYTES } from "@yesimbot/contracts/role-cards";
import { DocumentText as FileText, Setting2 as Settings } from "reicon-vue";
import { computed, ref, watch } from "vue";

import type { SubBot, SubBotRequest } from "../../../src/shared/agents";
import { api, ApiError } from "../lib/api";
import { isComputerDevice } from "../lib/devices";
import { confirmDialog } from "../lib/dialog";
import type { PickerOption } from "../lib/picker";
import { toast } from "../lib/toast";
import PickerMenu from "./PickerMenu.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";

/**
 * One 子 bot as its files (user's layout, 2026-12-02; the roles follow Muse): SOUL.md is its persona, AGENTS.md what it
 * is responsible for, MEMORY.md what its tasks learned, which it rewrites itself. 配置 holds what is no text: the
 * computer and the tools. Nothing is written until 保存; without `bot` it makes a new one.
 */
const props = defineProps<{ open: boolean; bot?: SubBot; names: string[]; tools: string[]; computers: DeviceView[]; file?: Tab }>();
const emit = defineEmits<{ close: [] }>();
type Tab = "config" | "persona" | "duty" | "lessons";
const ERRORS: Record<string, string> = {
  task_agent_config_required: "要写明 AGENTS.md，并至少选一个工具。",
  task_agent_limit: "子 Bot 已经太多了。",
  task_agent_computer_unknown: "这台电脑已经不在了，请重新选择。",
};
const tab = ref<Tab>("persona");
const draft = ref<SubBot>();
const avatar = ref<string>();
const pictureInput = ref<HTMLInputElement>();
const busy = ref(false),
  error = ref("");
const tabs = computed((): { id: Tab; label: string; note?: string }[] => [
  { id: "persona", label: "SOUL.md", note: "人设" },
  ...(props.bot ? [{ id: "lessons" as const, label: "MEMORY.md", note: "经验" }] : []),
  { id: "duty", label: "AGENTS.md", note: "职责" },
  { id: "config", label: "配置" },
]);
/** The open file's size, as an editor's status line. */
const meta = computed(() => {
  const now = draft.value;
  if (!now || tab.value === "config") return "";
  const text = now[tab.value];
  return `${text.split("\n").length} 行 · ${[...text].length} 字${dirty(tab.value) ? " · 未保存" : ""}`;
});
const blank = (): SubBot => ({ name: "", duty: "", persona: "", tools: [], lessons: "", updatedAt: 0 });
function reset() {
  draft.value = props.bot ? { ...props.bot, tools: [...props.bot.tools] } : blank();
  error.value = "";
}
watch(
  () => [props.open, props.bot?.name] as const,
  ([open]) => {
    if (!open) return;
    reset();
    avatar.value = props.bot?.avatar;
    tab.value = props.file ?? (props.bot ? "persona" : "config");
  },
  { immediate: true },
);
const saved = computed(() => props.bot ?? blank());
function dirty(id: Tab): boolean {
  const now = draft.value;
  if (!now) return false;
  if (id === "config")
    return now.name !== saved.value.name || (now.computer ?? "") !== (saved.value.computer ?? "") || now.tools.join("\n") !== saved.value.tools.join("\n");
  return now[id] !== saved.value[id];
}
const changed = computed(() => tabs.value.some((item) => dirty(item.id)));
/** A 子 bot without a duty or without tools can do nothing. */
const valid = computed(() => !!draft.value && !!draft.value.name.trim() && !!draft.value.duty.trim() && draft.value.tools.length > 0);
/** A tool the bot was given that is no longer declared stays listed, so it can be taken away. */
const toolChoices = computed(() => [...new Set([...props.tools, ...(draft.value?.tools ?? [])])]);
const computerOptions = computed((): PickerOption[] => [
  { value: "", label: "不使用" },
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
  if (!now || !valid.value) {
    error.value = ERRORS.task_agent_config_required!;
    return;
  }
  const name = now.name.trim();
  if (!props.bot && props.names.includes(name)) {
    error.value = "已经有这个名字的子 Bot。";
    return;
  }
  const request: SubBotRequest = {
    name,
    ...(dirty("duty") ? { duty: now.duty } : {}),
    ...(dirty("persona") ? { persona: now.persona } : {}),
    ...(dirty("config") ? { tools: now.tools, computer: now.computer ?? null } : {}),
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
}

function pickAvatar(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void setAvatar(file);
}

/** The picture is its own file: set or removed at once, apart from 保存. */
async function setAvatar(picture: File | null) {
  const bot = props.bot;
  if (!bot) return;
  const refused = "图片要 PNG、JPEG 或 WebP，5 MB 以内。";
  if (picture && picture.size > ROLE_CARD_PICTURE_MAX_BYTES) {
    error.value = refused;
    return;
  }
  busy.value = true;
  try {
    const result = await api<SubBot>(`/yesimbot/api/v1/agents/avatar?name=${encodeURIComponent(bot.name)}${picture ? "" : "&remove=1"}`, undefined, {
      rawBody: picture ?? new Blob([]),
    });
    avatar.value = result.avatar;
    error.value = "";
    toast(picture ? "已保存" : "已移除");
  } catch {
    error.value = refused;
  } finally {
    busy.value = false;
  }
}
</script>
<style scoped>
@reference "../styles/app.css";
/* An editor window (user's layout, 2026-12-02): a bar, the files as tabs on a grey strip, the text, a status bar. */
.editor-bar {
  flex-shrink: 0;
  min-height: 52px;
  padding: 10px 20px;
  border-color: var(--line);
  background: color-mix(in srgb, var(--surface-2) 45%, var(--bg));
}
.file-tabs {
  @apply bg-muted;
  display: flex;
  flex-shrink: 0;
  gap: 2px;
  padding: 8px 12px 0;
  overflow-x: auto;
  border-bottom: 1px solid var(--line);
}
.file-tab {
  @apply text-muted-foreground;
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border-radius: 8px 8px 0 0;
  font-size: 12px;
}
.file-tab.active {
  @apply bg-background font-medium text-foreground;
}
.field {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.field-name {
  @apply text-sm font-medium;
}
.file-text {
  @apply font-mono text-foreground;
  flex: 1;
  width: 100%;
  min-height: 0;
  padding: 16px 20px;
  resize: none;
  background: transparent;
  font-size: 13px;
  line-height: 1.75;
  outline: none;
}
</style>
