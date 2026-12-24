<template>
  <div class="grid min-w-0 gap-6">
    <p v-if="loading" class="muted text-sm" role="status">正在读取通知链接…</p>
    <template v-else>
      <SettingsGroup v-if="links.length" label="通知链接">
        <GroupRow v-for="link in links" :key="link.id" :title="link.title" :detail="nameOf(link.conversation)" :icon="LinkIcon">
          <Button variant="outline" size="sm" type="button" :aria-label="`复制${link.title}的链接`" @click="copy(link)">复制链接</Button>
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            class="text-faint hover:text-destructive"
            :aria-label="`删除${link.title}`"
            :disabled="busy"
            @click="remove(link)"
            ><Trash2
          /></Button>
        </GroupRow>
      </SettingsGroup>
      <form @submit.prevent="create">
        <SettingsGroup title="新链接">
          <GroupRow title="名称"><Input v-model="title" class="w-56 max-w-full" aria-label="名称" required maxlength="80" :disabled="busy" /></GroupRow>
          <GroupRow title="送到" help="链接收到的内容会进入这个对话，并唤醒 bot 处理">
            <PickerMenu v-model="conversation" class="w-56 max-w-full" field label="送到" :options="options" placeholder="选择对话" required :disabled="busy" />
          </GroupRow>
          <div class="flex justify-end p-4"><Button type="submit" size="sm" :disabled="busy || !title.trim() || !conversation">生成链接</Button></div>
        </SettingsGroup>
      </form>
      <SettingsGroup label="调用方式">
        <GroupRow title="调用方式" :icon="BookOpen" clickable @open="helpOpen = true" />
      </SettingsGroup>
    </template>
    <SettingsSubpage v-model:open="helpOpen" title="调用方式" dialog-class="sm:max-w-xl">
      <SettingsGroup label="请求">
        <div class="grid gap-2 p-4 text-sm">
          <p>POST · application/json · 每条最多 {{ maxCharacters }} 字</p>
          <pre class="overflow-x-auto">{ "event_id": "build-123", "content": "构建已完成。" }</pre>
        </div>
      </SettingsGroup>
    </SettingsSubpage>
  </div>
</template>
<script setup lang="ts">
import { BookOpen, Link as LinkIcon, Trash2 } from "reicon-vue";
import { computed, onBeforeUnmount, ref, watch } from "vue";

import type { NotificationLinkRequest, NotificationLinksResponse, NotificationLinkView } from "../../../src/shared/notification-links";
import { api } from "../lib/api";
import { confirmDialog } from "../lib/dialog";
import { trackEditor } from "../lib/editor-guard";
import type { PickerOption } from "../lib/picker";
import { toast, toastErrors } from "../lib/toast";
import { useConversationNames } from "../lib/use-conversation-names";
import { useTopic } from "../lib/use-topic";
import type { ConversationIndex } from "../state/history-types";
import GroupRow from "./group/GroupRow.vue";
import SettingsGroup from "./group/SettingsGroup.vue";
import PickerMenu from "./PickerMenu.vue";
import SettingsSubpage from "./SettingsSubpage.vue";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const PATH = "/yesimbot/api/v1/notification-links";
const emit = defineEmits<{ busy: [boolean] }>();
const links = ref<readonly NotificationLinkView[]>([]),
  maxCharacters = ref(0),
  title = ref(""),
  conversation = ref(""),
  busy = ref(false),
  loading = ref(true),
  loaded = ref(false),
  error = ref(""),
  helpOpen = ref(false);
toastErrors(
  error,
  () => (error.value = ""),
  () => busy.value || loading.value,
  () => (loaded.value ? undefined : () => void load()),
);
trackEditor(
  () => !!title.value.trim(),
  () => busy.value,
);
watch(busy, (value) => emit("busy", value), { flush: "sync" });
onBeforeUnmount(() => emit("busy", false));

const index = useTopic<ConversationIndex>("conversations");
const name = useConversationNames();
const channels = computed(() => new Map((index.data?.channels ?? []).map((channel) => [channel.key, channel])));
/** The most recently active first. */
const options = computed((): PickerOption[] =>
  [...channels.value.values()]
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
    .map((channel) => ({ value: channel.key, label: name(channel) })),
);
function nameOf(key: string): string {
  const channel = channels.value.get(key);
  return channel ? name(channel) : key;
}

function show(response: NotificationLinksResponse) {
  links.value = response.links;
  maxCharacters.value = response.maxCharacters;
  loaded.value = true;
}
async function load() {
  loading.value = true;
  try {
    show(await api<NotificationLinksResponse>(PATH, undefined, { fresh: true }));
    error.value = "";
  } catch {
    error.value = "无法读取通知链接，请重试。";
  } finally {
    loading.value = false;
  }
}
async function change(request: NotificationLinkRequest): Promise<boolean> {
  if (busy.value) return false;
  busy.value = true;
  try {
    show(await api<NotificationLinksResponse>(PATH, request));
    error.value = "";
    return true;
  } catch {
    error.value = "通知链接更新失败，请重试。";
    return false;
  } finally {
    busy.value = false;
  }
}
async function create() {
  if (!(await change({ action: "create", conversation: conversation.value, title: title.value.trim() }))) return;
  title.value = "";
  conversation.value = "";
}
async function remove(link: NotificationLinkView) {
  if (await confirmDialog({ title: `删除「${link.title}」？`, message: "链接立即失效。", confirmLabel: "删除", danger: true }))
    await change({ action: "remove", id: link.id });
}
async function copy(link: NotificationLinkView) {
  try {
    await navigator.clipboard.writeText(new URL(link.path, location.origin).href);
    toast("链接已复制");
  } catch {
    error.value = "复制失败。";
  }
}
void load();
</script>
<style scoped>
@reference "../styles/app.css";

pre {
  @apply rounded-xl bg-group p-4 text-sm;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
