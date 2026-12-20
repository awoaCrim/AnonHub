<template>
  <BotFileWindow
    v-model:tab="tab"
    :open="open"
    :title="create ? '新建 Bot' : (bot?.name ?? identity.name)"
    :tabs="tabs"
    :text="{ persona: soul, memory: memory.text, agents, rules, config: undefined, sessions: undefined }[tab]"
    :busy="busy || state.busy || state.loading"
    :valid="(!!preset || !cardDirty || !!name.trim()) && (!create || models.length < 2 || !!model)"
    :creating="create"
    @close="emit('close')"
    @save="save"
    @reset="reset"
    @avatar="setPicture('reference', $event)"
  >
    <template v-if="!create" #avatar>
      <BotAvatar v-if="main" class="rounded-full" style="--avatar-size: 28px" />
      <SubBotAvatar v-else :name="bot!.name" :avatar="bot!.avatar" style="--avatar-size: 28px" />
    </template>
    <template v-if="bot && !main" #actions>
      <Button variant="ghost" size="sm" class="rounded-full" :disabled="locked || busy || changed" @click="makeMain">设为主 Bot</Button>
      <Button
        variant="ghost"
        size="icon-sm"
        class="rounded-full text-destructive hover:text-destructive"
        aria-label="删除 Bot"
        title="删除 Bot"
        :disabled="locked || busy"
        @click="remove"
        ><Trash2
      /></Button>
    </template>
    <textarea v-show="tab === 'persona'" v-model="soul" class="bot-file-text" spellcheck="false" aria-label="SOUL.md" :disabled="locked"></textarea>
    <MemoryFile v-if="open && main" v-show="tab === 'memory'" ref="memoryFile" @state="memory = $event" />
    <textarea v-show="tab === 'agents'" v-model="agents" class="bot-file-text" spellcheck="false" aria-label="AGENTS.md"></textarea>
    <textarea v-if="main" v-show="tab === 'rules'" v-model="rules" class="bot-file-text" spellcheck="false" aria-label="RULES.md"></textarea>
    <BotSessions v-if="bot && !main" v-show="tab === 'sessions'" :sessions="bot.sessions ?? []" />
    <div v-show="tab === 'config'" class="grid min-h-0 content-start gap-6 overflow-y-auto px-5 py-4">
      <div v-if="create && state.snapshot?.presets.length" class="field">
        <span class="field-name">模板</span>
        <PickerMenu v-model="preset" field label="模板" :options="templates" :disabled="locked" />
      </div>
      <div v-if="!preset" class="pair">
        <label class="field"><span class="field-name">名字</span><Input v-model="name" :maxlength="ROLE_CARD_NAME_MAX" :disabled="locked" /></label>
        <label class="field"
          ><span class="field-name">自称</span><Input v-model="nickname" :maxlength="ROLE_CARD_NAME_MAX" :placeholder="name" :disabled="locked"
        /></label>
      </div>
      <div v-if="!main && models.length > 1" class="field">
        <span class="field-name">默认模型</span>
        <PickerMenu v-model="model" field label="默认模型" :options="modelOptions" />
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
  parseSoul,
  ROLE_CARD_NAME_MAX,
  ROLE_CARD_PICTURE_MAX_BYTES,
  ROLE_CARD_PICTURES,
  soulOf,
  type RoleCardPictureKey,
} from "@yesimbot/contracts/role-cards";
import { GalleryAdd as ImagePlus, Trash2 } from "reicon-vue";
import { computed, onBeforeUnmount, ref, watch } from "vue";

import type { BotFilesRequest, BotsSnapshot, BotView } from "../../../src/shared/agents";
import type { PluginsSnapshot } from "../../../src/shared/plugin-config";
import { api } from "../lib/api";
import { confirmDialog } from "../lib/dialog";
import type { PickerOption } from "../lib/picker";
import { addPluginInstance } from "../lib/plugin-actions";
import { flattenPlugins, pluginError } from "../lib/plugin-config";
import { toast, toastErrors } from "../lib/toast";
import { useTopic } from "../lib/use-topic";
import { injectBotIdentity } from "../shell/bot-identity";
import BotAvatar from "../shell/BotAvatar.vue";
import { cardPictureUrl, createRoleEditor } from "../state/role-editor";
import BotFileWindow from "./BotFileWindow.vue";
import BotSessions from "./BotSessions.vue";
import MemoryFile from "./MemoryFile.vue";
import PickerMenu from "./PickerMenu.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export type CharacterFile = "persona" | "memory" | "agents" | "rules" | "config" | "sessions";

/**
 * A 普通 bot as its files, the main one and the others alike (user, 2026-12-02; the roles follow Muse): SOUL.md is its
 * role card's text, AGENTS.md how it works and what its tasks learned (its 经验 section), and the main bot alone has
 * MEMORY.md, the instance's memories, and RULES.md, the rules every bot keeps to (user, 2026-12-20).
 * 配置 holds the card's names and pictures. Pictures apply at once, the rest with 保存. Without `bot` it is the main bot
 * that has no card yet, which 保存 makes; with `create` a new bot, blank or a copy of a built-in card.
 */
const props = defineProps<{ open: boolean; bot?: BotView; create?: boolean; file?: CharacterFile }>();
const emit = defineEmits<{ close: [] }>();
const identity = injectBotIdentity();
const plugins = useTopic<PluginsSnapshot>("plugins");
const bots = useTopic<BotsSnapshot>("agents");
const entry = computed(() => flattenPlugins(plugins.data?.tree ?? []).find((item) => !item.group && item.name === "yesimbot-roleplay"));
const view = createRoleEditor(),
  state = view.state;
const tab = ref<CharacterFile>("persona"),
  soul = ref(""),
  name = ref(""),
  nickname = ref(""),
  agents = ref(""),
  rules = ref(""),
  preset = ref(""),
  model = ref(""),
  memory = ref({ dirty: false, text: "" }),
  memoryFile = ref<InstanceType<typeof MemoryFile>>(),
  pictureInput = ref<HTMLInputElement>(),
  busy = ref(false),
  error = ref("");
toastErrors(error, () => (error.value = ""), busy);
toastErrors(
  () => state.error,
  () => (state.error = ""),
  () => state.busy || state.loading,
  () => (state.snapshot ? undefined : () => void view.load(state.path, props.bot?.character)),
);
const main = computed(() => !props.create && (!props.bot || !!props.bot.main));
const locked = computed(() => state.loading || !plugins.data?.writable || !!entry.value?.locked);
/** The card in the editor; absent while the bot has none. */
const card = computed(() => (props.create ? undefined : state.snapshot?.cards.find((item) => item.id === state.id)));
const savedSoul = computed(() => soulOf(card.value ? state.saved : blankRoleCardText()));
const savedName = computed(() => (card.value ? state.saved.name : props.create ? "" : identity.value.name));
const savedNickname = computed(() => (card.value ? state.saved.nickname : ""));
const namesDirty = computed(() => name.value !== savedName.value || nickname.value !== savedNickname.value);
const cardDirty = computed(() => soul.value !== savedSoul.value || namesDirty.value);
const savedRules = computed(() => (main.value ? (bots.data?.rules ?? "") : ""));
const savedAgents = computed(() => (props.create ? "" : props.bot ? (props.bot.instructions ?? "") : (bots.data?.instructions ?? "")));
/** The main bot speaks with the conversation's model; another one's work runs on its own choice or the first, and a new one has to choose. */
const models = computed(() => bots.data?.models ?? []);
const modelOptions = computed((): PickerOption[] => models.value.map((value) => ({ value, label: value })));
const savedModel = computed(() => (props.create ? "" : props.bot?.model && models.value.includes(props.bot.model) ? props.bot.model : (models.value[0] ?? "")));
const tabs = computed(() => {
  const config = { id: "config" as const, label: "配置", dirty: !!preset.value || namesDirty.value || model.value !== savedModel.value };
  if (preset.value) return [config];
  return [
    { id: "persona" as const, label: "SOUL.md", note: "人设", dirty: soul.value !== savedSoul.value },
    ...(main.value ? [{ id: "memory" as const, label: "MEMORY.md", note: "记忆", dirty: memory.value.dirty }] : []),
    { id: "agents" as const, label: "AGENTS.md", note: "约定和经验", dirty: agents.value !== savedAgents.value },
    ...(main.value ? [{ id: "rules" as const, label: "RULES.md", note: "规矩", dirty: rules.value !== savedRules.value }] : []),
    config,
    ...(props.bot && !main.value ? [{ id: "sessions" as const, label: "会话", dirty: false }] : []),
  ];
});
const changed = computed(() => tabs.value.some((item) => item.dirty));
const pictures = computed(
  () =>
    Object.fromEntries(ROLE_CARD_PICTURES.map(({ key }) => [key, card.value && cardPictureUrl(state.path, card.value, key)])) as Partial<
      Record<RoleCardPictureKey, string>
    >,
);
const templates = computed((): PickerOption[] => [
  { value: "", label: "空白" },
  ...(state.snapshot?.presets ?? []).map((item, index) => ({ value: item.id, label: item.name, divider: !index })),
]);

function resetCard() {
  soul.value = savedSoul.value;
  name.value = savedName.value;
  nickname.value = savedNickname.value;
}
function reset() {
  error.value = state.error = "";
  preset.value = "";
  resetCard();
  agents.value = savedAgents.value;
  rules.value = savedRules.value;
  model.value = savedModel.value;
  memoryFile.value?.reset();
}
/** Opening reads the card afresh; a path that is only known later is read then. */
watch(
  [() => props.open, () => entry.value?.path],
  async ([open, path], [wasOpen]) => {
    if (!open) return;
    if (!wasOpen) {
      tab.value = props.create ? "config" : (props.file ?? "persona");
      reset();
    }
    if (path && (!wasOpen || path !== state.path) && (await view.load(path, props.bot?.character))) resetCard();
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
// RULES.md, which the main bot writes too on the account holder's word, likewise.
watch(savedRules, (now, before) => {
  if (rules.value === before) rules.value = now;
});
watch(savedModel, (now, before) => {
  if (model.value === before) model.value = now;
});

/** Writes SOUL.md and the names into the card; without one it is made, from the chosen template, and roleplay switched on. */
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
  if (preset.value) {
    if (!(await view.addPreset(preset.value))) return false;
  } else {
    if (!card.value) view.create();
    view.edit({ ...state.value, ...fields });
    if (!(await view.save())) return false;
    if (!props.create) resetCard();
  }
  return !entry.value || entry.value.enabled || (await view.setEnabled(true));
}

async function save() {
  if (busy.value) return;
  const called = preset.value ? templates.value.find((item) => item.value === preset.value)!.label : name.value.trim();
  if (cardDirty.value || preset.value) {
    if ((bots.data?.items ?? []).some((item) => item.name === called && (!props.bot || item.character !== props.bot.character))) {
      error.value = "已经有这个名字的 Bot。";
      return;
    }
  }
  busy.value = true;
  error.value = "";
  try {
    const made = !card.value && (!!props.create || cardDirty.value);
    if ((made || cardDirty.value) && !(await saveCard())) return;
    // A card made here has no files yet: what the bot went by until now goes with it.
    const character = props.bot?.character ?? (made ? state.id : undefined);
    const files: BotFilesRequest = {
      ...(character ? { character } : {}),
      ...(agents.value !== savedAgents.value || (made && agents.value) ? { agents: agents.value } : {}),
      ...(character && model.value !== savedModel.value ? { model: model.value } : {}),
      ...(rules.value !== savedRules.value ? { rules: rules.value } : {}),
    };
    if (Object.keys(files).some((key) => key !== "character")) await api("/yesimbot/api/v1/agents/files", files);
    if (main.value && memory.value.dirty && !(await memoryFile.value?.save())) {
      tab.value = "memory";
      return;
    }
    toast(props.create ? "已创建" : "已保存");
    emit("close");
  } catch {
    error.value = "没有保存，请重试。";
  } finally {
    busy.value = false;
  }
}

/** Every conversation speaks as it from the next message on. */
async function makeMain() {
  const bot = props.bot!;
  if (!(await confirmDialog({ title: `让「${bot.name}」当主 Bot？`, confirmLabel: "设为主 Bot" }))) return;
  if (await view.switchCard(bot.character!)) toast("已设为主 Bot");
}

async function remove() {
  const bot = props.bot!;
  if (!(await confirmDialog({ title: `删除「${bot.name}」？`, confirmLabel: "删除", danger: true }))) return;
  if (!(await view.remove(bot.character!))) return;
  toast("已删除");
  emit("close");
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
    error.value = "请先保存人设，再设置头像。";
    return;
  }
  if (picture && picture.size > ROLE_CARD_PICTURE_MAX_BYTES) {
    error.value = "图片须为 PNG、JPEG 或 WebP，且不超过 20 MB。";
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
