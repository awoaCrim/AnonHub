<template>
  <LoadingRows v-if="loading && !loaded" class="px-5 py-4" label="正在读取记忆" />
  <p v-else-if="loaded && !shown" class="px-5 py-4 text-sm text-muted-foreground">暂无记忆</p>
  <div v-else-if="shown" class="memory" :class="{ 'topic-open': opened }">
    <nav class="topics" aria-label="记忆主题">
      <section v-for="conversation in conversations" :key="conversation.channel" class="conversation">
        <h3 class="conversation-name">{{ sourceOf(conversation.channel) }}</h3>
        <button
          v-for="topic in conversation.topics"
          :key="topic.key"
          type="button"
          class="topic"
          :class="{ active: topic.key === shown.key }"
          :aria-current="topic.key === shown.key || undefined"
          @click="opened = topic.key"
        >
          <span class="min-w-0 flex-1">{{ topic.name }}</span>
          <span v-if="unsaved.has(topic.key)" class="size-1.5 shrink-0 rounded-full bg-primary" role="img" aria-label="未保存"></span>
        </button>
      </section>
    </nav>
    <article :key="shown.key" class="note">
      <header class="note-head">
        <Button variant="ghost" size="icon-sm" class="note-back rounded-full" aria-label="返回主题列表" @click="opened = ''"><ArrowLeft2 /></Button>
        <h4 class="note-title">{{ shown.name }}</h4>
      </header>
      <section v-for="item in shown.entries" :key="item.id" class="intent-scope entry" :data-memory-id="item.id">
        <div class="entry-text" :data-text="`${drafts[item.id]} `">
          <textarea v-model="drafts[item.id]" rows="1" spellcheck="false" :aria-label="documentTitle(item.text)" :disabled="busy"></textarea>
        </div>
        <div class="entry-meta">
          <time>{{ formatTime(item.updatedAt) }}</time>
          <Button
            variant="ghost"
            size="icon-sm"
            class="intent-target rounded-full"
            aria-label="删除这段记忆"
            title="删除这段记忆"
            :disabled="busy"
            @click="remove(item)"
            ><Trash2
          /></Button>
        </div>
      </section>
    </article>
  </div>
</template>
<script setup lang="ts">
import { ArrowLeft2, Trash2 } from "reicon-vue";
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

interface Topic {
  key: string;
  name: string;
  updatedAt: number;
  entries: Memory[];
}

/**
 * The main bot's MEMORY.md: its topics by conversation on the left, the open one's entries on the right, each edited in
 * place (user, 2026-12-25; as one long text the conversations, topics and entries could not be told apart). A narrow
 * window shows one of the two. Every entry has its own revision, so `save` writes only the changed ones.
 */
const emit = defineEmits<{ state: [value: { dirty: boolean }] }>();
const conversationName = useConversationNames();
const items = ref<Memory[]>([]),
  drafts = reactive<Record<string, string>>({}),
  loaded = ref(false),
  loading = ref(false),
  opened = ref(""),
  busy = ref(false),
  error = ref("");
const changed = computed(() => items.value.filter((item) => drafts[item.id] !== item.text));
const unsaved = computed(() => new Set(changed.value.map(topicKey)));
/** Conversations and their topics, the latest changed first, as the bot is shown them. */
const conversations = computed(() => {
  const topics = new Map<string, Map<string, Topic>>();
  for (const item of items.value) {
    const own = topics.get(item.channel) ?? new Map<string, Topic>();
    topics.set(item.channel, own);
    const topic = own.get(item.topic) ?? { key: topicKey(item), name: item.topic, updatedAt: 0, entries: [] };
    own.set(item.topic, topic);
    topic.entries.push(item);
    topic.updatedAt = Math.max(topic.updatedAt, item.updatedAt);
  }
  return [...topics]
    .map(([channel, own]) => ({ channel, topics: [...own.values()].sort((left, right) => right.updatedAt - left.updatedAt) }))
    .sort((left, right) => right.topics[0]!.updatedAt - left.topics[0]!.updatedAt);
});
/** The open topic; until one is chosen, the first. */
const shown = computed(() => {
  const all = conversations.value.flatMap((conversation) => conversation.topics);
  return all.find((topic) => topic.key === opened.value) ?? all[0];
});
watch(
  () => changed.value.length > 0,
  (dirty) => emit("state", { dirty }),
  { immediate: true },
);
toastErrors(
  error,
  () => (error.value = ""),
  () => loading.value || busy.value,
  () => (loaded.value ? undefined : () => void load()),
);
let disposed = false;
onBeforeUnmount(() => (disposed = true));

function topicKey(item: Memory) {
  return `${item.channel}/${item.topic}`;
}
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
        opened.value = topicKey(item);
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
      const conflicting = changed.value[0];
      if (conflicting) opened.value = topicKey(conflicting);
      await load(conflicting?.id);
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

function sourceOf(channel: string) {
  const item = items.value.find((row) => row.channel === channel);
  return item?.source ? conversationName(item.source) : "已删除的会话";
}
void load();
defineExpose({ save, reset });
</script>
<style scoped>
@reference "../styles/app.css";
.memory {
  container-type: inline-size;
  display: flex;
  flex: 1;
  min-height: 0;
}
.topics {
  flex: 0 0 256px;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 16px 12px;
  background: color-mix(in srgb, var(--surface-2) 45%, var(--bg));
}
.conversation + .conversation {
  margin-top: 24px;
}
.conversation-name {
  @apply truncate text-xs font-medium text-muted-foreground;
  padding: 0 12px 8px;
}
.topic {
  @apply text-sm text-foreground;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  padding: 8px 12px;
  border-radius: 8px;
  text-align: left;
  line-height: 20px;
  overflow-wrap: anywhere;
}
.topic:hover {
  background: color-mix(in srgb, var(--text) 4%, transparent);
}
.topic.active {
  @apply font-medium;
  background: color-mix(in srgb, var(--text) 8%, transparent);
}
.note {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 24px 20px;
}
.note-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 12px 12px;
}
.note-title {
  min-width: 0;
  font-size: 18px;
  font-weight: 600;
  line-height: 28px;
  overflow-wrap: anywhere;
}
.note-back {
  display: none;
}
.entry {
  padding: 12px 12px 4px;
  border-radius: 12px;
}
.entry + .entry {
  margin-top: 12px;
}
.entry:is(:hover, :focus-within) {
  background: color-mix(in srgb, var(--text) 3%, transparent);
}
/* The hidden copy of the text sizes the box, also while the tab is not shown. */
.entry-text {
  display: grid;
}
.entry-text::after,
.entry-text > textarea {
  @apply text-foreground;
  grid-area: 1 / 1;
  min-width: 0;
  font-size: 14px;
  line-height: 24px;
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
.entry-meta {
  @apply text-xs text-muted-foreground;
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 32px;
}
@container (max-width: 599px) {
  .topics {
    flex: 1;
  }
  .topic.active {
    @apply font-normal;
    background: none;
  }
  .topic-open > .topics,
  .memory:not(.topic-open) > .note {
    display: none;
  }
  .note-back {
    display: inline-flex;
  }
  .note-head {
    padding-left: 4px;
  }
}
</style>
