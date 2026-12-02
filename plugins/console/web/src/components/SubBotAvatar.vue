<template>
  <img v-if="url" :src="url" alt="" class="sub-bot-avatar object-cover" />
  <span v-else class="sub-bot-avatar grid place-items-center bg-muted font-semibold text-foreground" aria-hidden="true">{{ name.slice(0, 1) }}</span>
</template>
<script setup lang="ts">
import { computed } from "vue";

import { subBotAvatarUrl } from "../../../src/shared/agents";

/** A 子 bot's picture, or the first character of its name; `--avatar-size` sets its size (36px). */
const props = defineProps<{ name: string; avatar?: string }>();
const url = computed(() => subBotAvatarUrl(props));
</script>
<style scoped>
.sub-bot-avatar {
  width: var(--avatar-size, 36px);
  height: var(--avatar-size, 36px);
  flex: none;
  border-radius: 999px;
  font-size: calc(var(--avatar-size, 36px) * 0.4);
}
</style>
