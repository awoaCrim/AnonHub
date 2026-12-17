<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <button type="button" class="switcher" :class="{ bar }" aria-label="切换会话">
        <Menu v-if="!bar" class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span class="truncate">{{ current ? `# ${current.title}` : botName }}</span>
        <ChevronDown class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" :side-offset="8" class="w-64 rounded-2xl p-2">
      <DropdownMenuLabel class="text-xs font-medium text-muted-foreground">单聊</DropdownMenuLabel>
      <DropdownMenuItem class="channel" :class="{ chosen: !current }" @select="emit('select', '')">
        <BotAvatar style="--avatar-size: 20px" /><span class="truncate">{{ botName }}</span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <div class="flex items-center justify-between pr-1">
        <DropdownMenuLabel class="text-xs font-medium text-muted-foreground">群聊</DropdownMenuLabel>
        <DropdownMenuItem class="h-6 gap-1 rounded-full px-2 text-xs text-muted-foreground" @select="emit('create')"
          ><Plus class="size-3" />新建</DropdownMenuItem
        >
      </div>
      <DropdownMenuItem v-for="group in groups" :key="group.id" class="channel" :class="{ chosen: group.id === selected }" @select="emit('select', group.id)">
        <Hashtag class="size-4 shrink-0 text-muted-foreground" /><span class="min-w-0 flex-1 truncate">{{ group.title }}</span
        ><span class="shrink-0 text-xs text-muted-foreground">{{ group.members.length }}</span>
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>
<script setup lang="ts">
import { Add as Plus, ChevronDown, Hashtag, Menu } from "reicon-vue";
import { computed } from "vue";

import type { BotGroup } from "../../../src/shared/agents";
import BotAvatar from "../shell/BotAvatar.vue";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";

/**
 * The pill at the chat's top left (user's layout, 2026-12-02): it names what is shown and opens the list of what can
 * be, the one private chat with the bot and the groups of 子 bot.
 */
/** `bar`: shown as the phone top bar's title instead of the pill over the messages. */
const props = defineProps<{ botName: string; groups: BotGroup[]; selected: string; bar?: boolean }>();
const emit = defineEmits<{ select: [id: string]; create: [] }>();
const current = computed(() => props.groups.find((group) => group.id === props.selected));
</script>
<style scoped>
@reference "../styles/app.css";
.switcher {
  @apply bg-muted text-foreground;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  height: 32px;
  padding: 0 12px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 500;
  /* The owner's choice (2026-12-12): faint until pointed at, focused or open, so it does not hide the messages. */
  opacity: 0.55;
  transition:
    opacity var(--t-mid) ease,
    background-color var(--t-fast) ease;
}
.switcher:hover,
.switcher:focus-visible,
.switcher[data-state="open"] {
  opacity: 1;
}
.switcher:hover,
.switcher[data-state="open"] {
  /* Mixed with the page, not with transparency: once it shows in full, nothing under it shows through. */
  background: color-mix(in srgb, var(--text) 8%, var(--bg));
}
/* The phone top bar's title: the name in the bar's own type, no pill, nothing faded. */
.switcher.bar {
  opacity: 1;
  gap: 4px;
  height: 36px;
  padding: 0 8px;
  background: transparent;
  font-size: 16px;
  font-weight: 600;
}
.switcher.bar:hover,
.switcher.bar[data-state="open"] {
  @apply bg-muted;
}
.channel {
  gap: 8px;
  min-height: 36px;
  border-radius: 10px;
}
.channel.chosen {
  @apply bg-muted font-medium;
}
</style>
