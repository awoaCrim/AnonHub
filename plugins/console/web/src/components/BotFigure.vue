<template>
  <svg viewBox="0 0 48 48" aria-hidden="true">
    <path :d="body.path" :fill="COLORS[parts.color].value" />
    <rect v-for="x in [15.3, 28.1]" :key="x" :x="x" :y="body.eyes - 4.2" width="4.6" height="8.4" rx="2.3" fill="#fff" />
  </svg>
</template>
<script setup lang="ts">
import { splitBotLook, type BotLook } from "@yesimbot/contracts/bot-looks";
import { computed } from "vue";

import { BODIES, COLORS } from "../lib/bot-looks";

/** One of the characters 子 bots are drawn as. */
const props = defineProps<{ look: BotLook }>();
const parts = computed(() => splitBotLook(props.look));
const body = computed(() => BODIES[parts.value.shape]);
</script>
