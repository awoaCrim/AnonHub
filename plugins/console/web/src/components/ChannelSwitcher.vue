<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <button type="button" class="switcher" aria-label="切换会话">
        <h1 class="truncate">{{ title }}</h1>
        <ChevronDown class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" class="w-64">
      <DropdownMenuLabel>单聊</DropdownMenuLabel>
      <DropdownMenuCheckboxItem :model-value="!selected" @select="emit('select', '')">{{ botName }}</DropdownMenuCheckboxItem>
      <DropdownMenuSeparator />
      <DropdownMenuLabel>群聊</DropdownMenuLabel>
      <DropdownMenuCheckboxItem v-for="group in groups" :key="group.id" :model-value="group.id === selected" @select="emit('select', group.id)">
        <span class="truncate">{{ group.title }}</span>
      </DropdownMenuCheckboxItem>
      <DropdownMenuItem @select="emit('create')"><Plus class="size-4" />新建群聊</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
<script setup lang="ts">
import { Add as Plus, ChevronDown } from "reicon-vue";
import { computed } from "vue";

import type { BotGroup } from "../../../src/shared/agents";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

/** The chat's title, which opens the list of what can be shown here: the one private chat with the bot, and the groups of 子 bot. */
const props = defineProps<{ botName: string; groups: BotGroup[]; selected: string }>();
const emit = defineEmits<{ select: [id: string]; create: [] }>();
const title = computed(() => props.groups.find((group) => group.id === props.selected)?.title ?? props.botName);
</script>
<style scoped>
.switcher {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: calc(100% - 48px);
  margin: 0 0 16px -8px;
  padding: 0 8px;
  border-radius: 10px;
  color: var(--text);
  transition: background-color var(--t-fast) ease;
}
.switcher:hover {
  background: color-mix(in srgb, var(--text) 4%, transparent);
}
.switcher h1 {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  line-height: 28px;
}
</style>
