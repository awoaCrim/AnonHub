<template>
  <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain py-3">
    <Alert v-if="error" variant="destructive" role="alert" class="mx-5 mb-3 w-auto"
      >{{ error }}<Button variant="outline" size="sm" :disabled="loading || busy" @click="load">重新读取</Button></Alert
    >
    <LoadingRows v-if="loading && !loaded" class="px-5" label="正在读取记忆" />
    <section v-if="lessons || lessonsShown" class="entry">
      <div class="entry-text" :data-text="`${lessons} `">
        <textarea v-model="lessons" rows="1" maxlength="4000" spellcheck="false" aria-label="后台经验" :disabled="busy" @focus="lessonsShown = true"></textarea>
      </div>
      <div class="entry-meta">后台经验</div>
    </section>
    <p v-if="loaded && !items.length && !lessons && !lessonsShown" class="px-5 py-1 font-mono text-[13px] text-muted-foreground">暂无记忆</p>
    <section v-for="item in items" :key="item.id" class="entry" :data-memory-id="item.id">
      <div class="entry-text" :data-text="`${drafts[item.id]} `">
        <textarea v-model="drafts[item.id]" rows="1" spellcheck="false" :aria-label="documentTitle(item.content)" :disabled="busy"></textarea>
      </div>
      <ChatAttachments v-if="item.attachments?.length" class="mt-2" :attachments="attachmentsOf(item)" @open="viewing = $event" />
      <div class="entry-meta">
        <span class="truncate"
          >{{ sourceOf(item) }}<template v-if="item.updatedAt"> · {{ formatTime(item.updatedAt) }}</template></span
        >
        <PickerMenu v-model="ranges[item.id]" class="ml-auto" label="可见范围" :options="RANGES" :disabled="busy"
          ><span class="text-xs">{{ LABELS[ranges[item.id]!] }}</span></PickerMenu
        >
        <Button variant="ghost" size="icon-sm" class="rounded-full" aria-label="删除这条记忆" :disabled="busy" @click="remove(item)"
          ><Trash2 class="size-4"
        /></Button>
      </div>
    </section>
    <AttachmentViewer :attachment="viewing" @close="viewing = undefined" />
  </div>
</template>
<script setup lang="ts">
import { platformLabel } from "@yesimbot/contracts/platforms";
import { Trash2 } from "reicon-vue";
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";

import type { ChatAttachment } from "../../../src/shared/chat";
import { api, ApiError } from "../lib/api";
import { confirmDialog } from "../lib/dialog";
import { documentTitle } from "../lib/document-summary";
import { formatTime } from "../lib/format";
import { toast } from "../lib/toast";
import AttachmentViewer from "./AttachmentViewer.vue";
import ChatAttachments from "./ChatAttachments.vue";
import LoadingRows from "./LoadingRows.vue";
import PickerMenu from "./PickerMenu.vue";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";

type Visibility = "owner" | "conversation" | "shared";

interface Memory {
  id: string;
  content: string;
  visibility: Visibility;
  revision: number;
  updatedAt?: number;
  source?: { platform?: string; channelId?: string };
  attachments?: { index: number; name?: string; mediaType: string; byteLength: number }[];
}

/**
 * The main bot's MEMORY.md (user, 2026-12-02): every memory one after another as one text, each edited in place. They
 * stay separate records underneath, with their own source, range and revision, so `save` writes only the changed ones.
 * What the bot learned in its background work (`lessons`) comes first; the window saves it.
 */
const emit = defineEmits<{ state: [value: { dirty: boolean; text: string }] }>();
const lessons = defineModel<string>("lessons", { default: "" });
/** Emptied while being edited, it stays in place. */
const lessonsShown = ref(false);
const LABELS: Record<Visibility, string> = { owner: "主人私有", conversation: "原会话", shared: "公开共享" };
const RANGES = (["owner", "conversation", "shared"] as const).map((value) => ({ value, label: LABELS[value] }));
/** Pictures a browser shows in place; anything else opens as a file. */
const SHOWN_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const items = ref<Memory[]>([]),
  drafts = reactive<Record<string, string>>({}),
  ranges = reactive<Record<string, Visibility>>({}),
  viewing = ref<ChatAttachment>(),
  loaded = ref(false),
  loading = ref(false),
  busy = ref(false),
  error = ref("");
const changed = computed(() => items.value.filter((item) => drafts[item.id] !== item.content || ranges[item.id] !== item.visibility));
watch(
  [() => changed.value.length > 0, () => [lessons.value, ...items.value.map((item) => drafts[item.id])].filter(Boolean).join("\n\n")],
  ([dirty, text]) => emit("state", { dirty, text }),
  {
    immediate: true,
  },
);
let disposed = false;
onBeforeUnmount(() => (disposed = true));

function accept(item: Memory) {
  drafts[item.id] = item.content;
  ranges[item.id] = item.visibility;
}

/** Reads every memory, page by page. What was typed into one stays, except in `fresh`. */
async function load(fresh?: string) {
  if (loading.value) return;
  loading.value = true;
  error.value = "";
  const typed = new Set(changed.value.map((item) => item.id).filter((id) => id !== fresh));
  try {
    const all: Memory[] = [];
    let cursor: string | undefined;
    do {
      const page = await api<{ memories: Memory[]; nextCursor?: string }>(
        `/yesimbot/api/v1/memory${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
        undefined,
        { fresh: true },
      );
      all.push(...page.memories);
      cursor = page.nextCursor;
    } while (cursor && !disposed);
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
      const content = drafts[item.id]!;
      if (!content.trim()) {
        error.value = "记忆正文不能为空，不要的请删除。";
        return false;
      }
      const result = await api<Memory>("/yesimbot/api/v1/memory", {
        action: "update",
        id: item.id,
        revision: item.revision,
        content,
        ...(ranges[item.id] === item.visibility ? {} : { visibility: ranges[item.id] }),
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
      error.value = "有一条记忆刚在别处更新，已显示最新内容。";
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
  if (!(await confirmDialog({ title: "删除这条记忆？", message: "聊天记录不受影响。", confirmLabel: "删除", danger: true }))) return;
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

function attachmentsOf(item: Memory): ChatAttachment[] {
  return (item.attachments ?? []).map((attachment) => {
    const image = SHOWN_IMAGES.has(attachment.mediaType);
    return {
      kind: image ? "image" : "file",
      name: attachment.name ?? `${image ? "图片" : "文件"} ${attachment.index}`,
      url: `/yesimbot/api/v1/memory/attachment?${new URLSearchParams({ id: item.id, index: String(attachment.index) })}`,
      size: attachment.byteLength,
    };
  });
}

function sourceOf(item: Memory) {
  return item.source?.platform ? `${platformLabel(item.source.platform)}${item.source.channelId ? ` ${item.source.channelId}` : ""}` : "原有记忆";
}
void load();
defineExpose({ save, reset });
</script>
<style scoped>
@reference "../styles/app.css";
.entry {
  padding: 8px 20px;
}
.entry:focus-within,
.entry:has([data-state="open"]) {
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
/*
 * Where it came from, its range and 删除 open under the entry being worked on; the rest reads as one text. An open menu
 * has the focus itself, and the row it hangs on stays.
 */
.entry-meta {
  @apply text-xs text-muted-foreground;
  display: none;
  align-items: center;
  gap: 8px;
  min-height: 32px;
}
.entry:focus-within .entry-meta,
.entry:has([data-state="open"]) .entry-meta {
  display: flex;
}
</style>
