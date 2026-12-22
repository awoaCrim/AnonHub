<template>
  <TooltipProvider :delay-duration="150">
    <Tooltip v-model:open="open" disable-closing-trigger>
      <TooltipTrigger as="span" role="button" tabindex="0" class="help-tip" :aria-label="`${label}的说明`" @click.stop.prevent="open = true"
        ><HelpCircle aria-hidden="true"
      /></TooltipTrigger>
      <TooltipContent :collision-padding="16" class="max-w-72 rounded-xl px-4 py-3 text-sm leading-relaxed text-pretty whitespace-pre-line">{{
        text
      }}</TooltipContent>
    </Tooltip>
  </TooltipProvider>
</template>
<script setup lang="ts">
import { HelpCircle } from "reicon-vue";
import { ref } from "vue";

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./ui/tooltip";

/**
 * What a setting does, behind a question mark (user, 2026-12-21): shown on hover, on focus and, on a phone, on a tap;
 * never as text on the page. A span, not a button: it also sits in rows that are links and in read-only fieldsets.
 */
defineProps<{ label: string; text: string }>();
const open = ref(false);
</script>
<style scoped>
.help-tip {
  position: relative;
  z-index: 1;
  display: inline-grid;
  flex: none;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 8px;
  color: var(--text-3);
  cursor: help;
  transition: color var(--t-fast) ease;
}
.help-tip :deep(svg) {
  width: 18px;
  height: 18px;
}
.help-tip:hover,
.help-tip[data-state$="open"] {
  color: var(--text);
}
.help-tip:focus-visible {
  outline: 2px solid var(--ring);
}
</style>
