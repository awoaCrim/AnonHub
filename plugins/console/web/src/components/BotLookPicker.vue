<template>
  <div class="grid gap-4">
    <div class="choices" role="radiogroup" aria-label="形象">
      <button
        v-if="mark"
        type="button"
        role="radio"
        class="choice"
        aria-label="官方图标"
        title="官方图标"
        :aria-checked="!look && !avatar"
        @click="emit('pick', null)"
      >
        <SubBotAvatar name="" :engine="engine" style="--avatar-size: 32px" />
      </button>
      <button
        v-for="shape in BOT_SHAPES"
        :key="shape"
        type="button"
        role="radio"
        class="choice"
        :aria-label="BODIES[shape].name"
        :title="BODIES[shape].name"
        :aria-checked="!avatar && parts?.shape === shape"
        @click="emit('pick', `${shape}-${color}`)"
      >
        <BotFigure :look="`${shape}-${color}`" class="size-8" />
      </button>
    </div>
    <div class="choices" role="radiogroup" aria-label="颜色">
      <button
        v-for="item in BOT_COLORS"
        :key="item"
        type="button"
        role="radio"
        class="choice"
        :aria-label="COLORS[item].name"
        :title="COLORS[item].name"
        :aria-checked="!avatar && parts?.color === item"
        @click="emit('pick', `${parts?.shape ?? 'ghost'}-${item}`)"
      >
        <span class="size-6 rounded-full" :style="{ background: COLORS[item].value }"></span>
      </button>
    </div>
    <Button variant="secondary" size="sm" type="button" class="justify-self-start" @click="emit('upload')">上传图片</Button>
  </div>
</template>
<script setup lang="ts">
import { BOT_COLORS, BOT_SHAPES, splitBotLook, type BotLook } from "@yesimbot/contracts/bot-looks";
import { computed } from "vue";

import type { BotView } from "../../../src/shared/agents";
import { BODIES, COLORS } from "../lib/bot-looks";
import BotFigure from "./BotFigure.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import { Button } from "./ui/button";

/** What a 子 bot can look like: a character and its color, its CLI's mark (`null`), or a picture of one's own. */
const props = defineProps<{ look?: BotLook; avatar?: string; engine?: BotView["engine"] }>();
const emit = defineEmits<{ pick: [look: BotLook | null]; upload: [] }>();
const mark = computed(() => props.engine === "claude" || props.engine === "codex");
const parts = computed(() => (props.look ? splitBotLook(props.look) : undefined));
const color = computed(() => parts.value?.color ?? "blue");
</script>
<style scoped>
.choices {
  display: grid;
  grid-auto-flow: column;
  justify-content: start;
  gap: 4px;
}
@media (max-width: 640px) {
  .choices {
    grid-auto-flow: row;
    grid-template-columns: repeat(4, 44px);
  }
}
.choice {
  display: grid;
  width: 44px;
  height: 44px;
  place-items: center;
  border-radius: 12px;
}
.choice:hover {
  background: var(--surface-2);
}
.choice[aria-checked="true"] {
  background: var(--surface-3);
}
</style>
