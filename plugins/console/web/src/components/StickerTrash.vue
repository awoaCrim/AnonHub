<template>
  <SettingsGroup title="回收站">
    <LoadingRows v-if="!state.trash && state.loading" :count="1" label="正在读取回收站" />
    <p v-else-if="state.trash && !items.length" class="empty">暂无</p>
    <ul v-else class="items">
      <li v-for="item in items" :key="item.scopeKey + item.id" class="item">
        <img class="thumb" :src="stickerImageUrl(item)" alt="" width="48" height="48" loading="lazy" />
        <span class="text">
          <span class="title">{{ item.description || item.category }}</span>
          <span v-if="item.description" class="category">{{ item.category }}</span>
        </span>
        <Button variant="outline" size="sm" class="rounded-full" :disabled="!!state.busy" @click="control.restore(item)">恢复</Button>
        <Button variant="ghost" size="sm" class="rounded-full text-destructive" :disabled="!!state.busy" @click="purge(item)">彻底删除</Button>
      </li>
    </ul>
  </SettingsGroup>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from "vue";

import type { TrashedSticker } from "../../../src/shared/stickers";
import { confirmDialog } from "../lib/dialog";
import { toastErrors } from "../lib/toast";
import { createStickerTrash, stickerImageUrl } from "../state/sticker-trash";
import SettingsGroup from "./group/SettingsGroup.vue";
import LoadingRows from "./LoadingRows.vue";
import { Button } from "./ui/button";

/** 能力 · 表情包: what the model deleted, which the owner can bring back or remove for good. */
const control = createStickerTrash(),
  state = control.state;
toastErrors(
  () => state.error,
  () => (state.error = ""),
  () => state.loading || !!state.busy,
  () => (state.trash ? undefined : () => void control.load()),
);
const items = computed(() => (state.trash?.available ? state.trash.items : []));

async function purge(item: TrashedSticker) {
  if (await confirmDialog({ title: "彻底删除这张表情包？", confirmLabel: "彻底删除", danger: true })) await control.purge(item);
}
onMounted(() => void control.load());
onBeforeUnmount(control.dispose);
</script>
<style scoped>
@reference "../styles/app.css";

.empty {
  @apply px-4 text-sm text-muted-foreground;
}
.items {
  display: grid;
  gap: 4px;
}
.item {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 12px 16px;
}
.thumb {
  width: 48px;
  height: 48px;
  flex: none;
  border-radius: 12px;
  object-fit: cover;
}
.text {
  display: grid;
  flex: 1 1 0;
  min-width: 0;
}
.title {
  @apply truncate font-medium;
}
.category {
  @apply truncate text-sm text-muted-foreground;
}
</style>
