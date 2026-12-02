<template>
  <section aria-label="记忆" @click.capture="rememberFocus">
    <!-- A heading like 角色卡 above it; the memories themselves open in the dialog. -->
    <h3>
      <button type="button" class="memory-entry" :disabled="busy" @click="openList">
        <span class="file-head mr-auto"
          ><FileText class="size-4 shrink-0" /><span class="file-name">MEMORY.md</span><span>记忆</span
          ><span v-if="loaded" class="tabular-nums">{{ count }}</span></span
        ><span class="grid size-8 place-items-center text-muted-foreground"><ChevronRight class="size-4" /></span>
      </button>
    </h3>
    <Dialog :open="!!opened && open" @update:open="updateOpen">
      <DialogContent class="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl" :aria-describedby="undefined" @close-auto-focus="restoreFocus">
        <DialogHeader class="shrink-0 px-6 pb-4 pr-14 pt-6 text-left">
          <div class="flex min-w-0 items-center gap-2">
            <Button v-if="selected" variant="ghost" size="icon-sm" class="-ml-2 shrink-0 rounded-full" aria-label="返回全部记忆" @click="back"
              ><ArrowLeft class="size-4"
            /></Button>
            <DialogTitle class="min-w-0 truncate leading-normal"
              >{{ selected ? documentTitle(selected.content) : "记忆"
              }}<span v-if="!selected && loaded" class="ml-2 font-normal tabular-nums text-muted-foreground">{{ count }}</span></DialogTitle
            >
          </div>
        </DialogHeader>
        <div ref="content" class="min-h-0 min-w-0 overflow-y-auto overscroll-contain px-6 pb-6">
          <Alert v-if="error" variant="destructive" class="mb-4"
            >{{ error }}<Button variant="outline" size="sm" :disabled="loading || busy" @click="load()">重新读取</Button></Alert
          >
          <section v-if="selected" class="space-y-5" aria-label="记忆详情">
            <label class="grid gap-2 text-sm"
              >记忆正文<Textarea
                v-model="draft"
                aria-label="记忆正文"
                class="min-h-72 leading-relaxed"
                :aria-invalid="!!problem"
                @change="commit()"
                @input="problem = ''"
            /></label>
            <p v-if="problem" class="text-sm text-destructive" role="alert">{{ problem }}</p>
            <section v-if="selected.attachments?.length" class="grid gap-1 text-sm" aria-label="附件">
              附件<ChatAttachments :attachments="attachmentsOf(selected)" @open="viewing = $event" />
            </section>
            <section class="space-y-4 rounded-lg border p-3 text-sm" aria-label="来源、范围与版本">
              <h3 class="font-medium">来源、范围与版本</h3>
              <PickerMenu :model-value="visibility" field label="可见范围" :options="visibilityOptions" @update:model-value="setVisibility" />
              <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
                <dt class="text-muted-foreground">来源</dt>
                <dd class="break-all">{{ sourceOf(selected) }}</dd>
                <dt class="text-muted-foreground">更新</dt>
                <dd>{{ selected.updatedAt ? formatTime(selected.updatedAt) : "未记录" }}</dd>
                <dt class="text-muted-foreground">版本</dt>
                <dd>{{ selected.revision }}</dd>
              </dl>
              <Button variant="ghost" size="sm" class="text-destructive" :disabled="busy" @click="remove(selected)"><Trash2 class="size-4" />删除记忆</Button>
            </section>
          </section>
          <template v-else>
            <LoadingRows v-if="loading && !loaded" label="正在读取记忆" />
            <p v-else-if="loaded && !items.length && !error" class="py-12 text-center text-sm text-muted-foreground">暂无记忆</p>
            <div v-if="items.length" class="arrive-list -mx-3 grid gap-1" aria-label="全部记忆">
              <button
                v-for="{ item, heading, body } in rows"
                :key="item.id"
                :data-memory-id="item.id"
                type="button"
                class="memory-row"
                :disabled="busy"
                @click="edit(item)"
              >
                <span v-if="heading" class="memory-heading">{{ heading }}</span>
                <span v-if="body" class="memory-text" :class="{ 'text-muted-foreground': heading }">{{ body }}</span>
                <span class="flex items-center gap-2 text-xs text-muted-foreground"
                  >{{ labels[item.visibility] }}<template v-if="item.updatedAt"> · {{ formatTime(item.updatedAt) }}</template
                  ><span v-if="item.attachments?.length" class="flex items-center gap-1" :aria-label="`${item.attachments.length} 个附件`"
                    ><Paperclip class="size-3.5" />{{ item.attachments.length }}</span
                  ></span
                >
              </button>
            </div>
            <Button v-if="cursor" variant="ghost" size="sm" class="mt-2 w-full rounded-full" :disabled="loading || busy" @click="load(true)">{{
              loading ? "正在读取…" : "加载更多记忆"
            }}</Button>
          </template>
        </div>
      </DialogContent>
    </Dialog>
    <AttachmentViewer :attachment="viewing" @close="viewing = undefined" />
  </section>
</template>
<script setup lang="ts">
import { platformLabel } from "@yesimbot/contracts/platforms";
import { ArrowLeft, ChevronRight, Paperclip, Trash2, DocumentText as FileText } from "reicon-vue";
import { computed, nextTick, onBeforeUnmount, ref } from "vue";

import type { ChatAttachment } from "../../../src/shared/chat";
import { api, ApiError } from "../lib/api";
import { confirmDialog } from "../lib/dialog";
import { documentPreview, documentTitle } from "../lib/document-summary";
import { trackEditor } from "../lib/editor-guard";
import { formatTime } from "../lib/format";
import { toast } from "../lib/toast";
import AttachmentViewer from "./AttachmentViewer.vue";
import ChatAttachments from "./ChatAttachments.vue";
import LoadingRows from "./LoadingRows.vue";
import PickerMenu from "./PickerMenu.vue";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";
import { Textarea } from "./ui/textarea";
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
/** Pictures a browser shows in place; anything else opens as a file. */
const SHOWN_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
defineProps<{ opened?: boolean }>();
const emit = defineEmits<{ open: []; close: [] }>();
const content = ref<HTMLElement>(),
  open = ref(false),
  items = ref<Memory[]>([]),
  cursor = ref<string>(),
  loaded = ref(false),
  loading = ref(false),
  busy = ref(false),
  error = ref("");
const selected = ref<Memory>(),
  viewing = ref<ChatAttachment>(),
  draft = ref(""),
  visibility = ref<Visibility>("owner"),
  problem = ref("");
/** Text typed but not saved yet: it is saved when the box loses focus or the dialog closes. */
const dirty = computed(() => !!selected.value && (draft.value !== selected.value.content || visibility.value !== selected.value.visibility));
const labels = { owner: "主人私有", conversation: "原会话", shared: "公开共享" };
/** How many memories are loaded; more exist while a cursor is left. */
const count = computed(() => `${items.value.length}${cursor.value ? "+" : ""}`);
/** Each memory as the list reads it: a Markdown heading on its own line, then the rest as plain text. */
const rows = computed(() =>
  items.value.map((item) => {
    const lines = item.content.split(/\r?\n/);
    const first = lines.findIndex((line) => line.trim());
    const heading = first >= 0 && /^\s*#{1,6}\s+/.test(lines[first]!) ? documentPreview(lines[first]!) : "";
    return { item, heading, body: documentPreview(heading ? lines.slice(first + 1).join("\n") : item.content) };
  }),
);
const visibilityOptions = computed(() => ["owner", "conversation", "shared"].map((value) => ({ value, label: labels[value as Visibility] })));
let disposed = false,
  queued = false,
  lastTrigger: HTMLElement | undefined;
trackEditor(
  () => dirty.value,
  () => busy.value,
);
onBeforeUnmount(() => {
  disposed = true;
});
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
  return item.source?.platform ? `${platformLabel(item.source.platform)}${item.source.channelId ? ` · ${item.source.channelId}` : ""}` : "原有记忆";
}

async function load(more = false) {
  if (loading.value || busy.value) return;
  loading.value = true;
  error.value = "";
  try {
    const result = await api<{ memories: Memory[]; nextCursor?: string }>(
      `/yesimbot/api/v1/memory${more && cursor.value ? "?cursor=" + encodeURIComponent(cursor.value) : ""}`,
      undefined,
      { fresh: true },
    );
    if (!disposed) {
      items.value = more ? [...items.value, ...result.memories] : result.memories;
      cursor.value = result.nextCursor;
      loaded.value = true;
      if (selected.value) {
        const current = items.value.find((item) => item.id === selected.value?.id);
        // A memory deleted elsewhere leaves its page: the dialog goes back to the whole list.
        if (current) select(current);
        else selected.value = undefined;
      }
    }
  } catch (cause) {
    if (!disposed)
      error.value =
        cause instanceof ApiError && cause.code === "memory_unavailable" ? "记忆服务尚未就绪，暂时无法读取文件。" : "记忆文件暂时无法读取，请稍后重试。";
  } finally {
    loading.value = false;
  }
}

function select(item: Memory) {
  selected.value = item;
  draft.value = item.content;
  visibility.value = item.visibility;
  problem.value = "";
}

function rememberFocus(event: MouseEvent) {
  lastTrigger = (event.target as Element).closest<HTMLElement>("button") ?? lastTrigger;
}

function restoreFocus(event: Event) {
  event.preventDefault();
  lastTrigger?.focus();
}

/** Opens every memory in one dialog, read afresh. */
function openList() {
  if (busy.value) return;
  selected.value = undefined;
  open.value = true;
  emit("open");
  void load();
}

function edit(item: Memory) {
  if (busy.value) return;
  select(item);
  void nextTick(() => content.value?.scrollTo({ top: 0 }));
}

/** Back to the whole list: what was typed is saved, like closing, and the memory just left keeps the focus. */
async function back() {
  const id = selected.value?.id;
  if (busy.value || !id) return;
  if (dirty.value && draft.value.trim()) void commit();
  selected.value = undefined;
  problem.value = "";
  await nextTick();
  [...(content.value?.querySelectorAll<HTMLButtonElement>("[data-memory-id]") ?? [])]
    .find((button) => button.dataset.memoryId === id)
    ?.focus({ preventScroll: false });
}

function updateOpen(value: boolean) {
  if (!value) close();
}

function setVisibility(value: string) {
  visibility.value = value as Visibility;
  void commit();
}

/** Closing saves what was typed (an emptied text is not saved) and never asks. */
function close() {
  if (busy.value) return;
  if (dirty.value && draft.value.trim()) void commit();
  selected.value = undefined;
  open.value = false;
  emit("close");
}

/**
 * Saves the open memory's text and range once they differ from the saved copy (user, 2026-11-26: 即改即存), with 撤销.
 * A save asked for while one runs follows it. A failed save keeps the typed text; a conflict shows the latest copy.
 */
async function commit(target?: { id: string; content: string; visibility: Visibility }) {
  const item = target ? items.value.find((row) => row.id === target.id) : selected.value;
  if (!item) return;
  const content = target?.content ?? draft.value,
    range = target?.visibility ?? visibility.value;
  if (content === item.content && range === item.visibility) return;
  if (!content.trim()) {
    problem.value = "记忆正文不能为空。";
    return;
  }
  if (busy.value) {
    queued = true;
    return;
  }
  const before = { id: item.id, content: item.content, visibility: item.visibility };
  busy.value = true;
  error.value = "";
  try {
    const result = await api<Memory>("/yesimbot/api/v1/memory", {
      action: "update",
      id: item.id,
      revision: item.revision,
      content,
      ...(range !== item.visibility ? { visibility: range } : {}),
    });
    if (disposed) return;
    items.value = items.value.map((row) => (row.id === item.id ? result : row));
    if (selected.value?.id === item.id) {
      selected.value = result;
      if (target) select(result);
    }
    toast(target ? "已撤销" : "已保存", "ok", undefined, target ? undefined : { label: "撤销", run: () => void commit(before) });
  } catch (cause) {
    if (disposed) return;
    if (cause instanceof ApiError && cause.code === "memory_revision_conflict") {
      toast("这份记忆刚在别处更新，已显示最新内容。", "danger");
      await refreshOne(item.id);
    } else toast("没能保存，请稍后重试。", "danger");
  } finally {
    busy.value = false;
    if (queued && !disposed) {
      queued = false;
      void commit();
    }
  }
}

/** Rereads the list after a conflict and shows the latest copy of the open memory. */
async function refreshOne(id: string) {
  busy.value = false;
  await load();
  const latest = items.value.find((row) => row.id === id);
  if (latest && selected.value?.id === id) select(latest);
}

async function remove(item: Memory) {
  if (await confirmDialog({ title: "删除这份记忆？", message: "删除后不再用于后续回复，不会删除原聊天记录。", confirmLabel: "删除记忆", danger: true }))
    await removeNow(item);
}

async function removeNow(item: Memory) {
  busy.value = true;
  error.value = "";
  try {
    await api("/yesimbot/api/v1/memory", { action: "delete", id: item.id, revision: item.revision });
    if (disposed) return;
    items.value = items.value.filter((row) => row.id !== item.id);
    selected.value = undefined;
    toast("记忆已删除。");
  } catch {
    if (!disposed) toast("没能删除，请稍后重试。", "danger");
  } finally {
    busy.value = false;
  }
}
void load();
</script>
<style scoped>
/* The heading row opens the list; its hover reaches past the text the way a list row's does. */
.memory-entry {
  display: flex;
  align-items: center;
  width: calc(100% + 16px);
  min-height: 40px;
  margin: 0 -8px;
  padding: 0 8px;
  border-radius: 12px;
  text-align: left;
  transition: background-color var(--t-fast) ease;
}
.memory-entry:hover:not(:disabled) {
  background: color-mix(in srgb, var(--text) 4%, transparent);
}
.memory-entry:active:not(:disabled) {
  background: color-mix(in srgb, var(--text) 7%, transparent);
}
.memory-entry:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
}
.memory-entry:disabled {
  cursor: default;
  opacity: 0.6;
}
/* One memory in the list: its text first, a quiet line under it; no box around each. */
.memory-row {
  display: grid;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 12px;
  border-radius: 12px;
  text-align: left;
  transition: background-color var(--t-fast) ease;
}
.memory-row:hover:not(:disabled) {
  background: color-mix(in srgb, var(--text) 4%, transparent);
}
.memory-row:active:not(:disabled) {
  background: color-mix(in srgb, var(--text) 7%, transparent);
}
.memory-row:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
}
.memory-row:disabled {
  cursor: default;
  opacity: 0.6;
}
.memory-heading {
  font-size: 14px;
  font-weight: 500;
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.memory-text {
  display: -webkit-box;
  overflow: hidden;
  font-size: 14px;
  line-height: 1.6;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 4;
}
.memory-heading + .memory-text {
  margin-top: -4px;
}
</style>
