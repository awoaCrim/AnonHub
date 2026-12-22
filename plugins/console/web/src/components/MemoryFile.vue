<template>
  <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain py-3">
    <LoadingRows v-if="loading && !loaded" class="px-5" label="正在读取记忆" />
    <p v-if="loaded && !items.length" class="px-5 py-1 font-mono text-[13px] text-muted-foreground">暂无记忆</p>
    <template v-for="(item, index) in items" :key="item.id">
      <h3 v-if="item.channel !== items[index - 1]?.channel" class="heading font-semibold"># {{ sourceOf(item) }}</h3>
      <h4 v-if="item.channel !== items[index - 1]?.channel || item.topic !== items[index - 1]?.topic" class="heading font-medium">## {{ item.topic }}</h4>
      <section class="entry" :data-memory-id="item.id">
        <div class="entry-text" :data-text="`${drafts[item.id]} `">
          <textarea v-model="drafts[item.id]" rows="1" spellcheck="false" :aria-label="documentTitle(item.text)" :disabled="busy"></textarea>
        </div>
        <div class="entry-meta">
          <span class="truncate">{{ formatTime(item.updatedAt) }}</span>
          <Button variant="ghost" size="icon-sm" class="ml-auto rounded-full" aria-label="删除这段记忆" :disabled="busy" @click="remove(item)"
            ><Trash2 class="size-4"
          /></Button>
        </div>
      </section>
    </template>
  </div>
</template>
<script setup lang="ts">
import { Trash2 } from "reicon-vue";
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";

import { api, ApiError } from "../lib/api";
import { confirmDialog } from "../lib/dialog";
import { documentTitle } from "../lib/document-summary";
import { formatTime } from "../lib/format";
import { toast, toastErrors } from "../lib/toast";
import { useConversationNames } from "../lib/use-conversation-names";
import type { ConversationChannelSummary } from "../state/history-types";
import LoadingRows from "./LoadingRows.vue";
import { Button } from "./ui/button";

interface Memory {
  id: string;
  channel: string;
  topic: string;
  text: string;
  revision: number;
  updatedAt: number;
  source?: Pick<ConversationChannelSummary, "type" | "platform" | "channelId" | "guildId" | "userId" | "selfId">;
}

/**
 * The main bot's MEMORY.md (user, 2026-12-02): every conversation's notes by topic, as one text, each entry edited in
 * place. They stay separate records underneath, with their own revision, so `save` writes only the changed ones.
 */
const emit = defineEmits<{ state: [value: { dirty: boolean; text: string }] }>();
const conversationName = useConversationNames();
const items = ref<Memory[]>([]),
  drafts = reactive<Record<string, string>>({}),
  loaded = ref(false),
  loading = ref(false),
  busy = ref(false),
  error = ref("");
const changed = computed(() => items.value.filter((item) => drafts[item.id] !== item.text));
watch(
  [
    () => changed.value.length > 0,
    () =>
      items.value
        .map((item) => drafts[item.id])
        .filter(Boolean)
        .join("\n\n"),
  ],
  ([dirty, text]) => emit("state", { dirty, text }),
  {
    immediate: true,
  },
);
toastErrors(
  error,
  () => (error.value = ""),
  () => loading.value || busy.value,
  () => (loaded.value ? undefined : () => void load()),
);
let disposed = false;
onBeforeUnmount(() => (disposed = true));

function accept(item: Memory) {
  drafts[item.id] = item.text;
}

/** Reads every memory. What was typed into one stays, except in `fresh`. */
async function load(fresh?: string) {
  if (loading.value) return;
  loading.value = true;
  error.value = "";
  const typed = new Set(changed.value.map((item) => item.id).filter((id) => id !== fresh));
  try {
    const { memories: all } = await api<{ memories: Memory[] }>("/yesimbot/api/v1/memory", undefined, { fresh: true });
    if (disposed) return;
    for (const item of all) if (!typed.has(item.id)) accept(item);
    items.value = all;
    loaded.value = true;
  } catch (cause) {
    if (!disposed) error.value = cause instanceof ApiError && cause.code === "memory_unavailable" ? "记忆服务尚未就绪。" : "暂时无法读取记忆，请稍后重试。";
  } finally {
    loading.value = false;
  }
}

/** Saves the changed memories one by one; false keeps the window open, with the rest still unsaved. */
async function save(): Promise<boolean> {
  if (busy.value) return false;
  busy.value = true;
  error.value = "";
  try {
    for (const item of changed.value) {
      const text = drafts[item.id]!;
      if (!text.trim()) {
        error.value = "记忆正文不能为空，不要的请删除。";
        return false;
      }
      const result = await api<Memory>("/yesimbot/api/v1/memory", {
        action: "update",
        id: item.id,
        revision: item.revision,
        text,
      });
      if (disposed) return false;
      items.value = items.value.map((row) => (row.id === item.id ? result : row));
      accept(result);
    }
    return true;
  } catch (cause) {
    if (disposed) return false;
    if (cause instanceof ApiError && cause.code === "memory_revision_conflict") {
      const conflicting = changed.value[0]?.id;
      await load(conflicting);
      error.value = "有一段记忆刚在别处更新，已显示最新内容。";
    } else error.value = "没有全部保存，请重试。";
    return false;
  } finally {
    busy.value = false;
  }
}

function reset() {
  error.value = "";
  for (const item of items.value) accept(item);
}

async function remove(item: Memory) {
  if (!(await confirmDialog({ title: "删除这段记忆？", message: "聊天记录不受影响。", confirmLabel: "删除", danger: true }))) return;
  busy.value = true;
  error.value = "";
  try {
    await api("/yesimbot/api/v1/memory", { action: "delete", id: item.id, revision: item.revision });
    if (disposed) return;
    items.value = items.value.filter((row) => row.id !== item.id);
    toast("已删除");
  } catch {
    if (!disposed) error.value = "没有删除，请重试。";
  } finally {
    busy.value = false;
  }
}

function sourceOf(item: Memory) {
  return item.source ? conversationName(item.source) : "已删除的会话";
}
void load();
defineExpose({ save, reset });
</script>
<style scoped>
@reference "../styles/app.css";
.heading {
  @apply font-mono text-foreground;
  padding: 8px 20px 0;
  font-size: 13px;
  line-height: 1.75;
}
.entry {
  padding: 8px 20px;
}
.entry:focus-within {
  background: color-mix(in srgb, var(--text) 3%, transparent);
}
/* The hidden copy of the text sizes the box, also while the tab is not shown. */
.entry-text {
  display: grid;
}
.entry-text::after,
.entry-text > textarea {
  @apply font-mono text-foreground;
  grid-area: 1 / 1;
  min-width: 0;
  font-size: 13px;
  line-height: 1.75;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.entry-text::after {
  content: attr(data-text);
  visibility: hidden;
}
.entry-text > textarea {
  overflow: hidden;
  padding: 0;
  border: 0;
  resize: none;
  background: transparent;
  outline: none;
}
/* Its time and 删除 open under the entry being worked on; the rest reads as one text. */
.entry-meta {
  @apply text-xs text-muted-foreground;
  display: none;
  align-items: center;
  gap: 8px;
  min-height: 32px;
}
.entry:focus-within .entry-meta {
  display: flex;
}
</style>
