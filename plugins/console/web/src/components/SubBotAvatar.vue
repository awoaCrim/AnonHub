<template>
  <span v-if="badge && mark && (url || look)" class="with-badge">
    <SubBotAvatar :name="name" :avatar="avatar" :look="look" />
    <span class="engine badge grid place-items-center" aria-hidden="true"><img :src="mark" alt="" /></span>
  </span>
  <img v-else-if="url" :src="url" alt="" class="sub-bot-avatar object-cover" />
  <BotFigure v-else-if="look" :look="look" class="sub-bot-avatar" />
  <span v-else-if="mark" class="sub-bot-avatar engine grid place-items-center" aria-hidden="true"><img :src="mark" alt="" /></span>
  <span v-else class="sub-bot-avatar grid place-items-center bg-muted font-semibold text-foreground" aria-hidden="true">{{ name.slice(0, 1) }}</span>
</template>
<script setup lang="ts">
import { computed } from "vue";

import { subBotAvatarUrl, type BotView } from "../../../src/shared/agents";
import claude from "../assets/engines/claude.svg";
import codex from "../assets/engines/codex.svg";
import muse from "../assets/engines/muse.svg";
import BotFigure from "./BotFigure.vue";

const MARKS: Record<NonNullable<BotView["engine"]>, string> = { claude, codex, muse };

/**
 * A 子 bot's picture; without one, the character it is drawn as, or the mark of the CLI it runs on. A bot that is gone,
 * whose name is all there is, shows its first character. `--avatar-size` sets its size (36px). With `badge` the mark
 * also sits in the corner of a picture or character.
 */
const props = defineProps<{ name: string; avatar?: string; look?: BotView["look"]; engine?: BotView["engine"]; badge?: boolean }>();
const url = computed(() => subBotAvatarUrl(props));
const mark = computed(() => (props.engine ? MARKS[props.engine] : undefined));
</script>
<style scoped>
.sub-bot-avatar {
  width: var(--avatar-size, 36px);
  height: var(--avatar-size, 36px);
  flex: none;
  font-size: calc(var(--avatar-size, 36px) * 0.4);
}
img.sub-bot-avatar,
span.sub-bot-avatar {
  border-radius: 999px;
}
.with-badge {
  position: relative;
  display: inline-flex;
  flex: none;
}
.badge {
  position: absolute;
  right: -4px;
  bottom: -4px;
  width: calc(var(--avatar-size, 36px) * 0.45);
  height: calc(var(--avatar-size, 36px) * 0.45);
  border-radius: 999px;
}
/* The marks are drawn for a light ground, as their own apps show them, in both themes. */
.engine {
  background: #fff;
  box-shadow: inset 0 0 0 1px rgb(0 0 0 / 8%);
}
/* Set off from the picture by a line in the ground's own colour (`--badge-ground` where that is not the page's). */
.badge.engine {
  box-shadow: 0 0 0 2px var(--badge-ground, var(--bg));
}
.engine img {
  width: 64%;
  height: 64%;
}
</style>
