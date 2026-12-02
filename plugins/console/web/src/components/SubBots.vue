<template>
  <section class="space-y-2" aria-label="子 Bot">
    <header class="flex items-center gap-1">
      <h3 class="mr-auto text-lg font-semibold">
        子 Bot <span v-if="topic.data" class="ml-1 font-normal text-muted-foreground">{{ bots.length }}</span>
      </h3>
      <Button variant="ghost" size="icon-sm" class="rounded-full text-muted-foreground" aria-label="新建子 Bot" :disabled="!topic.data" @click="create"
        ><Plus class="size-4"
      /></Button>
    </header>
    <LoadingRows v-if="!topic.data && !topic.failed" :count="1" label="正在读取子 Bot" />
    <p v-else-if="topic.failed && !topic.data" class="text-sm text-destructive" role="alert">暂时无法读取子 Bot，请稍后重试。</p>
    <p v-else-if="!bots.length" class="arrive px-2 text-sm text-muted-foreground">暂无子 Bot</p>
    <div v-else class="arrive-list grid gap-1">
      <button v-for="bot in bots" :key="bot.name" type="button" class="side-row" @click="open(bot)">
        <SubBotAvatar :name="bot.name" :avatar="bot.avatar" />
        <span class="grid min-w-0 flex-1">
          <strong class="side-row-title">{{ bot.name }}</strong>
          <span class="truncate text-xs text-muted-foreground">{{ bot.duty }}</span>
        </span>
      </button>
    </div>
    <Dialog :open="!!draft" @update:open="!$event && close()">
      <DialogContent v-if="draft" class="max-h-[90dvh] overflow-y-auto sm:max-w-2xl" :aria-describedby="undefined">
        <DialogHeader class="pr-6">
          <DialogTitle class="truncate leading-normal">{{ creating ? "新建子 Bot" : draft.name }}</DialogTitle>
        </DialogHeader>
        <Alert v-if="error" variant="destructive" role="alert">{{ error }}</Alert>
        <fieldset class="grid min-w-0 gap-6 border-0 p-0" :disabled="busy && creating">
          <div v-if="!creating" class="flex items-center gap-4">
            <button type="button" class="rounded-full" aria-label="更换头像" :disabled="busy" @click="pictureInput?.click()">
              <SubBotAvatar :name="draft.name" :avatar="draft.avatar" style="--avatar-size: 64px" />
            </button>
            <Button v-if="draft.avatar" type="button" variant="ghost" size="sm" :disabled="busy" @click="setAvatar(null)">移除头像</Button>
            <input
              ref="pictureInput"
              class="sr-only"
              tabindex="-1"
              type="file"
              accept="image/png,image/jpeg,image/webp"
              aria-label="选择头像"
              @change="pickAvatar"
            />
          </div>
          <label v-if="creating" class="field">
            <span class="field-name">名字</span>
            <Input v-model="draft.name" maxlength="40" />
          </label>
          <label class="field">
            <span class="field-name">职责</span>
            <Input v-model="draft.duty" maxlength="500" @change="save({ duty: draft.duty })" />
          </label>
          <label class="field">
            <span class="field-name">人设</span>
            <Textarea v-model="draft.persona" class="min-h-24" maxlength="4000" @change="save({ persona: draft.persona })" />
          </label>
          <div class="field">
            <span class="field-name">电脑</span>
            <PickerMenu
              field
              label="电脑"
              :model-value="draft.computer ?? ''"
              :options="computerOptions"
              @update:model-value="
                draft.computer = $event || undefined;
                save({ computer: $event || null });
              "
            />
          </div>
          <div class="field">
            <span class="field-name">工具</span>
            <ToggleGroup
              type="multiple"
              variant="outline"
              size="sm"
              :spacing="2"
              class="flex-wrap justify-start"
              aria-label="工具"
              :model-value="draft.tools"
              @update:model-value="setTools"
            >
              <ToggleGroupItem v-for="tool in toolChoices" :key="tool" :value="tool" class="px-3 font-mono text-xs">{{ tool }}</ToggleGroupItem>
            </ToggleGroup>
          </div>
          <label v-if="!creating" class="field">
            <span class="field-name">经验</span>
            <Textarea v-model="draft.lessons" class="min-h-32" maxlength="4000" @change="save({ lessons: draft.lessons })" />
          </label>
        </fieldset>
        <div class="flex items-center">
          <Button v-if="!creating" variant="ghost" size="sm" class="text-destructive" :disabled="busy" @click="remove">删除</Button>
          <Button v-else class="ml-auto" :disabled="busy || !draft.name.trim() || !draft.duty.trim() || !draft.tools.length" @click="createBot">{{
            busy ? "正在创建…" : "创建"
          }}</Button>
        </div>
      </DialogContent>
    </Dialog>
  </section>
</template>
<script setup lang="ts">
import type { DeviceView } from "@yesimbot/contracts";
import { ROLE_CARD_PICTURE_MAX_BYTES } from "@yesimbot/contracts/role-cards";
import { Add as Plus } from "reicon-vue";
import { computed, ref } from "vue";

import type { SubBot, SubBotRequest, SubBotsSnapshot } from "../../../src/shared/agents";
import { api, ApiError } from "../lib/api";
import { isComputerDevice } from "../lib/devices";
import { confirmDialog } from "../lib/dialog";
import type { PickerOption } from "../lib/picker";
import { toast } from "../lib/toast";
import { useTopic } from "../lib/use-topic";
import LoadingRows from "./LoadingRows.vue";
import PickerMenu from "./PickerMenu.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";

/**
 * The instance's 子 bot (user, 2026-12-02): the main bot sets them up and the account holder can too. Each has a duty,
 * a persona, the tools it may use and the computer it works on; its lessons are its own file, open to correction.
 * A change to an existing one is saved as it is made; a new one is written by 创建.
 */
const props = defineProps<{ computers: DeviceView[] }>();
const ERRORS: Record<string, string> = {
  task_agent_config_required: "要写明职责，并至少选一个工具。",
  task_agent_limit: "子 Bot 已经太多了。",
  task_agent_computer_unknown: "这台电脑已经不在了，请重新选择。",
};
const topic = useTopic<SubBotsSnapshot>("agents");
const bots = computed(() => topic.data?.items ?? []);
const draft = ref<SubBot>();
const pictureInput = ref<HTMLInputElement>();
const creating = ref(false),
  busy = ref(false),
  error = ref("");
/** A tool the bot was given that is no longer declared stays listed, so it can be taken away. */
const toolChoices = computed(() => [...new Set([...(topic.data?.tools ?? []), ...(draft.value?.tools ?? [])])]);
const computerOptions = computed((): PickerOption[] => [
  { value: "", label: "不使用" },
  // A device that only stores files is no computer to work on.
  ...props.computers.filter(isComputerDevice).map((device) => ({ value: device.deviceId, label: device.name })),
  // Its computer is gone from the list: still shown as what it is set to.
  ...(draft.value?.computer && !props.computers.some((device) => device.deviceId === draft.value!.computer)
    ? [{ value: draft.value.computer, label: "已移除的电脑", disabled: true }]
    : []),
]);

function open(bot: SubBot) {
  creating.value = false;
  error.value = "";
  draft.value = { ...bot, tools: [...bot.tools] };
}

function create() {
  creating.value = true;
  error.value = "";
  draft.value = { name: "", duty: "", persona: "", tools: [], lessons: "", updatedAt: 0 };
}

function close() {
  draft.value = undefined;
}

function setTools(value: unknown) {
  if (!draft.value || !Array.isArray(value)) return;
  // The last tool cannot be taken away: a 子 bot without tools can do nothing.
  if (!creating.value && !value.length) return;
  draft.value.tools = value as string[];
  void save({ tools: draft.value.tools });
}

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

/** Saves one changed field of an existing 子 bot. */
async function save(change: Omit<SubBotRequest, "name">) {
  if (!draft.value || creating.value) return;
  if ("duty" in change && !draft.value.duty.trim()) return;
  if (await send({ name: draft.value.name, ...change })) toast("已保存");
}

function pickAvatar(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void setAvatar(file);
}

/** Sets the open 子 bot's picture, or removes it. */
async function setAvatar(picture: File | null) {
  const bot = draft.value;
  if (!bot) return;
  if (picture && picture.size > ROLE_CARD_PICTURE_MAX_BYTES) {
    error.value = "图片要 PNG、JPEG 或 WebP，5 MB 以内。";
    return;
  }
  busy.value = true;
  try {
    const saved = await api<SubBot>(`/yesimbot/api/v1/agents/avatar?name=${encodeURIComponent(bot.name)}${picture ? "" : "&remove=1"}`, undefined, {
      rawBody: picture ?? new Blob([]),
    });
    if (draft.value?.name === bot.name) draft.value.avatar = saved.avatar;
    error.value = "";
    toast(picture ? "已保存" : "已移除");
  } catch {
    error.value = "图片要 PNG、JPEG 或 WebP，5 MB 以内。";
  } finally {
    busy.value = false;
  }
}

async function createBot() {
  const bot = draft.value;
  if (!bot) return;
  const name = bot.name.trim();
  if (bots.value.some((item) => item.name === name)) {
    error.value = "已经有这个名字的子 Bot。";
    return;
  }
  if (!(await send({ name, duty: bot.duty, persona: bot.persona, tools: bot.tools, ...(bot.computer ? { computer: bot.computer } : {}) }))) return;
  toast("已创建");
  close();
}

async function remove() {
  const bot = draft.value;
  if (!bot || !(await confirmDialog({ title: `删除「${bot.name}」？`, confirmLabel: "删除", danger: true }))) return;
  if (!(await send({ name: bot.name, remove: true }))) return;
  toast("已删除");
  close();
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
</style>
