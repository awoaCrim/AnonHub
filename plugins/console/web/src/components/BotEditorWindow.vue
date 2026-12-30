<template>
  <Dialog :open="open" @update:open="!$event && close()">
    <DialogContent class="flex h-[min(720px,88dvh)] flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-[960px]" :aria-describedby="undefined">
      <template v-if="$slots.actions" #actions><slot name="actions" /></template>
      <DialogHeader class="editor-bar flex-row items-center gap-3 text-left" :class="$slots.actions ? 'pr-44' : 'pr-14'">
        <Popover v-if="$slots.looks">
          <PopoverTrigger as-child>
            <button type="button" class="avatar-pick relative flex shrink-0 rounded-full" aria-label="更换头像" title="更换头像" :disabled="busy">
              <slot name="avatar" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" :side-offset="8" :collision-padding="16" class="w-auto rounded-2xl p-4"
            ><slot name="looks" :upload="() => pictureInput?.click()"
          /></PopoverContent>
        </Popover>
        <button
          v-else-if="$slots.avatar"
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
      <div class="hub-tabs px-5 pt-3" role="tablist" :aria-label="title">
        <button
          v-for="item in tabs"
          :key="item.id"
          type="button"
          role="tab"
          class="hub-tab inline-flex items-center gap-2"
          :class="{ active: tab === item.id }"
          :aria-selected="tab === item.id"
          @click="tab = item.id"
        >
          {{ item.label }}<span v-if="item.dirty" class="size-1 rounded-full bg-primary" role="img" aria-label="未保存"></span>
        </button>
      </div>
      <div class="flex min-h-0 flex-1 flex-col"><slot /></div>
      <div class="editor-bar flex items-center justify-end gap-2 border-t">
        <Button v-if="!creating" variant="ghost" size="sm" class="text-muted-foreground" :disabled="busy || !changed" @click="emit('reset')">重置</Button>
        <Button size="sm" :disabled="busy || (!creating && !changed)" @click="emit('save')">{{ creating ? "创建" : "保存" }}</Button>
      </div>
    </DialogContent>
  </Dialog>
</template>
<script setup lang="ts" generic="T extends string">
import { GalleryEdit } from "reicon-vue";
import { computed, ref } from "vue";

import { confirmDialog } from "../lib/dialog";
import { trackEditor } from "../lib/editor-guard";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";

/**
 * What a bot is made of, open for editing: a bar, its parts as tabs, the open one, 保存. The main bot and the others are
 * edited in the same window; with `looks` its avatar opens those to choose from, else it takes a picture. 保存 is
 * there as soon as something changed: what is still missing is said when it is pressed. Closing asks about unsaved edits. The parts go by what they are, not by their files' names (user, 2026-12-29).
 */
const props = defineProps<{
  open: boolean;
  title: string;
  tabs: { id: T; label: string; dirty?: boolean }[];
  busy?: boolean;
  creating?: boolean;
}>();
const emit = defineEmits<{ close: []; save: []; reset: []; avatar: [picture: File] }>();
const tab = defineModel<T>("tab", { required: true });
const pictureInput = ref<HTMLInputElement>();
const changed = computed(() => props.tabs.some((item) => item.dirty));
async function close() {
  if (changed.value && !props.busy && !(await confirmDialog({ title: "放弃未保存的修改？", confirmLabel: "放弃", cancelLabel: "继续编辑", danger: true })))
    return;
  emit("close");
}
trackEditor(
  () => props.open && changed.value,
  () => props.open && !!props.busy,
);
function pickAvatar(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) emit("avatar", file);
}
</script>
<style scoped>
@reference "../styles/app.css";
.editor-bar {
  flex-shrink: 0;
  min-height: 52px;
  padding: 10px 20px;
  border-color: var(--line);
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
</style>
