<template>
  <img v-if="url" :src="url" alt="" class="sub-bot-avatar object-cover" />
  <span v-else-if="mark" class="sub-bot-avatar engine grid place-items-center" aria-hidden="true"><img :src="mark" alt="" /></span>
  <span v-else class="sub-bot-avatar grid place-items-center bg-muted font-semibold text-foreground" aria-hidden="true">{{ (title || name).slice(0, 1) }}</span>
</template>
<script setup lang="ts">
import { computed } from "vue";

import { subBotAvatarUrl, type BotView } from "../../../src/shared/agents";
import claude from "../assets/engines/claude.svg";
import codex from "../assets/engines/codex.svg";

const MARKS: Partial<Record<NonNullable<BotView["engine"]>, string>> = { claude, codex };

/**
 * A 子 bot's picture; without one, a Claude Code or Codex bot shows that CLI's mark and any other the first character of
 * its post, or of its name. `--avatar-size` sets its size (36px).
 */
const props = defineProps<{ name: string; title?: string; avatar?: string; engine?: BotView["engine"] }>();
const url = computed(() => subBotAvatarUrl(props));
const mark = computed(() => (props.engine ? MARKS[props.engine] : undefined));
</script>
<style scoped>
.sub-bot-avatar {
  width: var(--avatar-size, 36px);
  height: var(--avatar-size, 36px);
  flex: none;
  border-radius: 999px;
  font-size: calc(var(--avatar-size, 36px) * 0.4);
}
/* The marks are drawn for a light ground, as their own apps show them, in both themes. */
.engine {
  background: #fff;
  box-shadow: inset 0 0 0 1px rgb(0 0 0 / 8%);
}
.engine img {
  width: 64%;
  height: 64%;
}
</style>
