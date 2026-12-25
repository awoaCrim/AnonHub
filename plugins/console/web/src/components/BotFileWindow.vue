<template>
  <Dialog :open="open" @update:open="!$event && emit('close')">
    <DialogContent class="flex h-[min(720px,88dvh)] flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-[960px]" :aria-describedby="undefined">
      <template v-if="$slots.actions" #actions><slot name="actions" /></template>
      <DialogHeader class="editor-bar flex-row items-center gap-3 border-b text-left" :class="$slots.actions ? 'pr-44' : 'pr-14'">
        <button
          v-if="$slots.avatar"
          type="button"
          class="avatar-pick relative flex shrink-0 rounded-full"
          aria-label="更换头像"
          title="更换头像"
          :disabled="busy"
          @click="pictureInput?.click()"
        >
          <slot name="avatar" /><span class="avatar-pick-mark" aria-hidden="true"><GalleryEdit class="size-[18px]" /></span>
        </button>
        <DialogTitle class="min-w-0 truncate text-sm font-semibold leading-normal">{{ title }}</DialogTitle>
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
      <div class="file-tabs" role="tablist" :aria-label="`${title}的文件`">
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
          <component :is="item.id === 'sessions' ? Messages : item.note ? FileText : Settings" class="size-3.5 shrink-0" />
          <span :class="{ 'font-mono': item.note }">{{ item.label }}</span>
          <span v-if="item.note" class="font-sans text-[11px] text-muted-foreground">{{ item.note }}</span>
          <span v-if="item.dirty" class="size-1 rounded-full bg-primary" role="img" aria-label="未保存"></span>
        </button>
      </div>
      <div class="flex min-h-0 flex-1 flex-col"><slot /></div>
      <div class="editor-bar flex items-center gap-2 border-t">
        <span class="mr-auto truncate font-mono text-[11px] text-muted-foreground">{{ meta }}</span>
        <Button v-if="!creating" variant="ghost" size="sm" class="text-muted-foreground" :disabled="busy || !changed" @click="emit('reset')">重置</Button>
        <Button size="sm" :disabled="busy || !changed || !valid" @click="emit('save')">{{ creating ? "创建" : "保存" }}</Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
<script setup lang="ts" generic="T extends string">
import { DocumentText as FileText, GalleryEdit, Messages, Setting2 as Settings } from "reicon-vue";
import { computed, ref } from "vue";

import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";

/**
 * A bot's editor window (user's layout, 2026-12-02): a bar, its files as tabs on a grey strip, the open one, a status
 * bar. The main bot and the others are edited in the same window. A tab without `note` is no file but settings, or its sessions.
 */
const props = defineProps<{
  open: boolean;
  title: string;
  tabs: { id: T; label: string; note?: string; dirty?: boolean }[];
  /** The open file's text, for the status line. */
  text?: string;
  busy?: boolean;
  valid?: boolean;
  creating?: boolean;
}>();
const emit = defineEmits<{ close: []; save: []; reset: []; avatar: [picture: File] }>();
const tab = defineModel<T>("tab", { required: true });
const pictureInput = ref<HTMLInputElement>();
const changed = computed(() => props.tabs.some((item) => item.dirty));
const meta = computed(() => {
  if (props.text === undefined) return "";
  const dirty = props.tabs.find((item) => item.id === tab.value)?.dirty;
  return `${props.text.split("\n").length} 行 · ${[...props.text].length} 字${dirty ? " · 未保存" : ""}`;
});
function pickAvatar(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) emit("avatar", file);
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
/* The avatar is a button: pointed at or focused, it says so. */
.avatar-pick-mark {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  border-radius: 999px;
  background: rgb(0 0 0 / 45%);
  color: #fff;
  opacity: 0;
  transition: opacity var(--t-fast) ease;
}
.avatar-pick:hover .avatar-pick-mark,
.avatar-pick:focus-visible .avatar-pick-mark {
  opacity: 1;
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
</style>
