<template>
  <BotFileWindow
    v-model:tab="tab"
    :open="open"
    :title="identity.name"
    :tabs="tabs"
    :text="{ persona: soul, memory: memory.text, agents, config: undefined }[tab]"
    :error="error || state.error"
    :busy="busy || state.busy || state.loading"
    :valid="!cardDirty || !!name.trim()"
    @close="emit('close')"
    @save="save"
    @reset="reset"
    @avatar="setPicture('reference', $event)"
  >
    <template #avatar><BotAvatar class="rounded-full" style="--avatar-size: 28px" /></template>
    <textarea v-show="tab === 'persona'" v-model="soul" class="bot-file-text" spellcheck="false" aria-label="SOUL.md" :disabled="locked"></textarea>
    <MemoryFile v-if="open" v-show="tab === 'memory'" ref="memoryFile" @state="memory = $event" />
    <textarea v-show="tab === 'agents'" v-model="agents" class="bot-file-text" maxlength="8000" spellcheck="false" aria-label="AGENTS.md"></textarea>
    <div v-show="tab === 'config'" class="grid min-h-0 gap-6 overflow-y-auto px-5 py-4">
      <div v-if="roles.length > 1" class="field">
        <span class="field-name">角色</span>
        <PickerMenu field label="角色" :model-value="state.id" :options="roles" :disabled="locked || cardDirty" @update:model-value="pickRole" />
      </div>
      <div class="pair">
        <label class="field"><span class="field-name">名字</span><Input v-model="name" :maxlength="ROLE_CARD_NAME_MAX" :disabled="locked" /></label>
        <label class="field"
          ><span class="field-name">自称</span><Input v-model="nickname" :maxlength="ROLE_CARD_NAME_MAX" :placeholder="name" :disabled="locked"
        /></label>
      </div>
      <div v-if="card" class="pair">
        <div v-for="item in ROLE_CARD_PICTURES" :key="item.key" class="field">
          <span class="field-name">{{ item.label }}</span>
          <button type="button" class="picture" :aria-label="`${pictures[item.key] ? '更换' : '上传'}${item.label}`" :disabled="locked" @click="pick(item.key)">
            <img v-if="pictures[item.key]" :src="pictures[item.key]" :alt="item.label" />
            <span v-else class="inline-flex items-center gap-2 text-sm text-muted-foreground"><ImagePlus class="size-4" aria-hidden="true" />上传</span>
          </button>
          <Button v-if="pictures[item.key]" variant="ghost" size="sm" type="button" class="justify-self-start" @click="setPicture(item.key, null)">移除</Button>
        </div>
        <input ref="pictureInput" class="sr-only" tabindex="-1" type="file" accept="image/png,image/jpeg,image/webp" aria-label="选择图片" @change="picked" />
      </div>
    </div>
  </BotFileWindow>
</template>
<script setup lang="ts">
import {
  blankRoleCardText,
  ROLE_CARD_NAME_MAX,
  ROLE_CARD_PICTURE_MAX_BYTES,
  ROLE_CARD_PICTURES,
  type RoleCardPictureKey,
} from "@yesimbot/contracts/role-cards";
import { GalleryAdd as ImagePlus } from "reicon-vue";
import { computed, onBeforeUnmount, ref, watch } from "vue";

import type { SubBotsSnapshot } from "../../../src/shared/agents";
import type { PluginsSnapshot } from "../../../src/shared/plugin-config";
import { api } from "../lib/api";
import { confirmDialog } from "../lib/dialog";
import { addPluginInstance } from "../lib/plugin-actions";
import { flattenPlugins, pluginError } from "../lib/plugin-config";
import { parseSoul, soulOf } from "../lib/soul";
import { toast } from "../lib/toast";
import { useTopic } from "../lib/use-topic";
import { injectBotIdentity } from "../shell/bot-identity";
import BotAvatar from "../shell/BotAvatar.vue";
import { cardPictureUrl, createRoleEditor } from "../state/role-editor";
import BotFileWindow from "./BotFileWindow.vue";
import MemoryFile from "./MemoryFile.vue";
import PickerMenu from "./PickerMenu.vue";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export type MainBotFile = "persona" | "memory" | "agents" | "config";

/**
 * The main bot as its files, in the same window as the other bots (user, 2026-12-02; the roles follow Muse): SOUL.md is
 * its role card's text, MEMORY.md its memories, AGENTS.md how it works, which it rewrites itself too. 配置 holds the
 * card's names and pictures, and which card it is when there are more. Pictures and the choice apply at once, the rest
 * with 保存; without a card, 保存 makes one.
 */
const props = defineProps<{ open: boolean; file?: MainBotFile }>();
const emit = defineEmits<{ close: [] }>();
const identity = injectBotIdentity();
const plugins = useTopic<PluginsSnapshot>("plugins");
const bots = useTopic<SubBotsSnapshot>("agents");
const entry = computed(() => flattenPlugins(plugins.data?.tree ?? []).find((item) => !item.group && item.name === "yesimbot-roleplay"));
const view = createRoleEditor(),
  state = view.state;
const tab = ref<MainBotFile>("persona"),
  soul = ref(""),
  name = ref(""),
  nickname = ref(""),
  agents = ref(""),
  memory = ref({ dirty: false, text: "" }),
  memoryFile = ref<InstanceType<typeof MemoryFile>>(),
  pictureInput = ref<HTMLInputElement>(),
  busy = ref(false),
  error = ref("");
const locked = computed(() => state.loading || !plugins.data?.writable || !!entry.value?.locked);
/** The card in the editor; absent while the bot has none. */
const card = computed(() => state.snapshot?.cards.find((item) => item.id === state.id));
const savedSoul = computed(() => soulOf(card.value ? state.saved : blankRoleCardText()));
const savedName = computed(() => (card.value ? state.saved.name : identity.value.name));
const namesDirty = computed(() => name.value !== savedName.value || nickname.value !== state.saved.nickname);
const cardDirty = computed(() => soul.value !== savedSoul.value || namesDirty.value);
const savedAgents = computed(() => bots.data?.instructions ?? "");
const tabs = computed(() => [
  { id: "persona" as const, label: "SOUL.md", note: "人设", dirty: soul.value !== savedSoul.value },
  { id: "memory" as const, label: "MEMORY.md", note: "记忆", dirty: memory.value.dirty },
  { id: "agents" as const, label: "AGENTS.md", note: "约定", dirty: agents.value !== savedAgents.value },
  { id: "config" as const, label: "配置", dirty: namesDirty.value },
]);
const pictures = computed(
  () =>
    Object.fromEntries(ROLE_CARD_PICTURES.map(({ key }) => [key, card.value && cardPictureUrl(state.path, card.value, key)])) as Partial<
      Record<RoleCardPictureKey, string>
    >,
);
const roles = computed(() => {
  const cards = (state.snapshot?.cards ?? []).filter((item) => !item.error).map((item) => ({ value: item.id, label: item.name }));
  return [...cards, ...(state.snapshot?.presets ?? []).map((item, index) => ({ value: `preset:${item.id}`, label: item.name, note: "内置", divider: !index }))];
});

function resetCard() {
  soul.value = savedSoul.value;
  name.value = savedName.value;
  nickname.value = state.saved.nickname;
}
function reset() {
  error.value = state.error = "";
  resetCard();
  agents.value = savedAgents.value;
  memoryFile.value?.reset();
}
/** Opening reads the card afresh; a path that is only known later is read then. */
watch(
  [() => props.open, () => entry.value?.path],
  async ([open, path], [wasOpen]) => {
    if (!open) return;
    if (!wasOpen) {
      tab.value = props.file ?? "persona";
      reset();
    }
    if (path && (!wasOpen || path !== state.path) && (await view.load(path))) resetCard();
  },
  { immediate: true },
);
// Without a card its name is the bot's shown one, which may arrive later.
watch(savedName, (now, before) => {
  if (name.value === before) name.value = now;
});
// AGENTS.md follows the bot's own rewrites until it is being edited here.
watch(savedAgents, (now, before) => {
  if (agents.value === before) agents.value = now;
});

/** Writes SOUL.md and the names into the card; without one, a first card is made and switched on. */
async function saveCard(): Promise<boolean> {
  const fields = { ...parseSoul(soul.value), name: name.value.trim(), nickname: nickname.value.trim() };
  if (!entry.value) {
    try {
      const added = await addPluginInstance(plugins.data!.revision, "yesimbot-roleplay");
      if (!added.path || !(await view.load(added.path))) return false;
    } catch (cause) {
      error.value = pluginError(cause);
      return false;
    }
  }
  if (!card.value) view.create();
  view.edit({ ...state.value, ...fields });
  if (!(await view.save())) return false;
  resetCard();
  return !entry.value || entry.value.enabled || (await view.setEnabled(true));
}

async function save() {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    if (cardDirty.value && !(await saveCard())) return;
    if (agents.value !== savedAgents.value) await api("/yesimbot/api/v1/agents/instructions", { text: agents.value });
    if (memory.value.dirty && !(await memoryFile.value?.save())) {
      tab.value = "memory";
      return;
    }
    toast("已保存");
    emit("close");
  } catch {
    error.value = "没有保存，请重试。";
  } finally {
    busy.value = false;
  }
}

async function pickRole(value: string) {
  if (value === state.id) return;
  const preset = value.startsWith("preset:");
  if (preset && !(await view.addPreset(value.slice("preset:".length)))) return;
  if (!(await view.switchCard(preset ? state.id : value))) return;
  resetCard();
  toast("已切换");
}

let picking: RoleCardPictureKey = "reference";
function pick(key: RoleCardPictureKey) {
  picking = key;
  pictureInput.value?.click();
}
function picked(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void setPicture(picking, file);
}
async function setPicture(key: RoleCardPictureKey, picture: File | null) {
  if (!card.value) {
    error.value = "先保存人设，再设置头像。";
    return;
  }
  if (picture && picture.size > ROLE_CARD_PICTURE_MAX_BYTES) {
    error.value = "图片要 PNG、JPEG 或 WebP，5 MB 以内。";
    return;
  }
  error.value = "";
  if (!picture && !(await confirmDialog({ title: `移除${key === "reference" ? "参考图" : "三视图"}？`, confirmLabel: "移除", danger: true }))) return;
  if (await view.setPicture(key, picture)) toast(picture ? "已保存" : "已移除");
}
onBeforeUnmount(view.dispose);
</script>
<style scoped>
@reference "../styles/app.css";
.field {
  display: grid;
  align-content: start;
  gap: 8px;
  min-width: 0;
}
.field-name {
  @apply text-sm font-medium;
}
.pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.picture {
  @apply rounded-lg border border-dashed border-border bg-muted/50;
  display: grid;
  place-items: center;
  aspect-ratio: 4 / 3;
  overflow: hidden;
}
.picture:has(img) {
  @apply border-solid;
}
.picture img {
  width: 100%;
  height: 100%;
  object-fit: contain;
}
</style>
