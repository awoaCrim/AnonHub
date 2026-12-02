<template>
  <Dialog :open="open" @update:open="!$event && emit('close')">
    <DialogContent v-if="draft" class="bot-editor gap-0 overflow-hidden p-0 sm:max-w-2xl" :aria-describedby="undefined">
      <DialogHeader class="flex-row items-center gap-3 px-6 pt-6 pr-14 text-left">
        <button v-if="bot" type="button" class="shrink-0 rounded-full" aria-label="更换头像" :disabled="busy" @click="pictureInput?.click()">
          <SubBotAvatar :name="draft.name" :avatar="avatar" style="--avatar-size: 40px" />
        </button>
        <DialogTitle class="min-w-0 flex-1 truncate leading-normal">{{ bot ? bot.name : "新建子 Bot" }}</DialogTitle>
        <Button v-if="bot && avatar" type="button" variant="ghost" size="sm" class="text-muted-foreground" :disabled="busy" @click="setAvatar(null)"
          >移除头像</Button
        >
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
      <Tabs v-model="tab" class="flex min-h-0 flex-1 flex-col gap-0">
        <TabsList class="mx-6 mt-4 h-auto max-w-[calc(100%-48px)] justify-start overflow-x-auto" aria-label="子 Bot 的文件">
          <TabsTrigger v-for="item in tabs" :key="item.id" :value="item.id" class="gap-1 font-mono text-xs"
            >{{ item.label }}<span v-if="dirty(item.id)" class="size-1 rounded-full bg-primary" role="img" aria-label="未保存"></span
          ></TabsTrigger>
        </TabsList>
        <Alert v-if="error" variant="destructive" role="alert" class="mx-6 mt-4 w-auto">{{ error }}</Alert>
        <div class="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          <div v-show="tab === 'config'" class="grid gap-6">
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
          </div>
          <Textarea v-show="tab === 'persona'" v-model="draft.persona" class="file-text" maxlength="4000" spellcheck="false" aria-label="SOUL.md" />
          <Textarea v-show="tab === 'duty'" v-model="draft.duty" class="file-text" maxlength="500" spellcheck="false" aria-label="AGENTS.md" />
          <Textarea v-show="tab === 'lessons'" v-model="draft.lessons" class="file-text" maxlength="4000" spellcheck="false" aria-label="MEMORY.md" />
        </div>
      </Tabs>
      <div class="flex items-center gap-2 px-6 pb-6 pt-2">
        <Button v-if="bot" variant="ghost" size="sm" class="text-destructive" :disabled="busy" @click="remove">删除</Button>
        <Button v-if="bot" variant="ghost" size="sm" class="ml-auto" :disabled="busy || !changed" @click="reset">重置</Button>
        <Button :class="{ 'ml-auto': !bot }" :disabled="busy || !changed || !valid" @click="save">{{ bot ? "保存" : "创建" }}</Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
<script setup lang="ts">
import type { DeviceView } from "@yesimbot/contracts";
import { ROLE_CARD_PICTURE_MAX_BYTES } from "@yesimbot/contracts/role-cards";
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
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";
import { Textarea } from "./ui/textarea";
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
const tabs = computed((): { id: Tab; label: string }[] => [
  { id: "persona", label: "SOUL.md" },
  ...(props.bot ? [{ id: "lessons" as const, label: "MEMORY.md" }] : []),
  { id: "duty", label: "AGENTS.md" },
  { id: "config", label: "配置" },
]);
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
.bot-editor {
  display: flex;
  flex-direction: column;
  height: min(640px, 90dvh);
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
  @apply font-mono text-sm;
  height: 100%;
  min-height: 240px;
  resize: none;
  line-height: 1.75;
}
</style>
