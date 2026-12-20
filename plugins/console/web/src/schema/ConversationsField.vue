<template>
  <div v-for="(key, index) in list" :key="key" class="item-row">
    <span class="min-w-0 flex-1 truncate text-sm">{{ nameOf(key) }}</span>
    <Button
      variant="ghost"
      size="icon-sm"
      type="button"
      class="text-faint hover:text-destructive"
      :aria-label="`移除${nameOf(key)}`"
      :disabled="store.disabled"
      @click="save(list.filter((_, i) => i !== index))"
      ><X
    /></Button>
  </div>
  <PickerMenu
    v-if="options.length"
    class="add"
    :model-value="''"
    :options="options"
    :label="`添加${collection.title}`"
    :disabled="store.disabled"
    @update:model-value="$event && save([...list, $event])"
    ><span class="add-row"><Plus aria-hidden="true" />添加</span></PickerMenu
  >
</template>
<script setup lang="ts">
import { Add as Plus, X } from "reicon-vue";
import { computed, inject } from "vue";

import PickerMenu from "../components/PickerMenu.vue";
import { Button } from "../components/ui/button";
import type { PickerOption } from "../lib/picker";
import { useConversationNames } from "../lib/use-conversation-names";
import { useTopic } from "../lib/use-topic";
import type { ConversationIndex } from "../state/history-types";
import { CONFIG_STORE, type ConfigStore } from "./config-store";
import type { Collection } from "./schema-model";

/**
 * A list of conversations (`widget: "conversations"`), kept by their storage keys and picked by name from the
 * conversations there are (user, 2026-12-20: no IDs typed by hand). A key no conversation has any more shows as itself.
 */
const props = defineProps<{ collection: Collection }>();
const store = inject(CONFIG_STORE) as ConfigStore;
const index = useTopic<ConversationIndex>("conversations");
const name = useConversationNames();
const list = computed(() => {
  const value = store.value(props.collection.path);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
});
const channels = computed(() => new Map((index.data?.channels ?? []).map((channel) => [channel.key, channel])));
function nameOf(key: string): string {
  const channel = channels.value.get(key);
  return channel ? name(channel) : key;
}
/** The conversations not picked yet, the most recently active first. */
const options = computed((): PickerOption<string>[] =>
  [...channels.value.values()]
    .filter((channel) => !list.value.includes(channel.key))
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
    .map((channel) => ({ value: channel.key, label: name(channel) })),
);
function save(next: string[]) {
  if (store.disabled) return;
  store.commit(props.collection.title, [[props.collection.path, next.length ? next : undefined]], { origins: [props.collection.path] });
}
</script>
<style scoped>
.item-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 52px;
  padding: 8px 8px 8px 16px;
}
.item-row + .item-row::before {
  content: "";
  position: absolute;
  top: 0;
  right: 16px;
  left: 16px;
  height: 1px;
  background: var(--group-line);
}
.add-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 48px;
  padding: 12px 12px;
  color: var(--accent-text);
  font-size: 16px;
}
/* 添加 reads as the other lists' 添加, without the select's arrow. */
.add :deep(button > svg:last-child) {
  display: none;
}
.add-row :deep(svg) {
  width: 18px;
  height: 18px;
  color: var(--accent-text);
}
</style>
