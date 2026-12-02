<template>
  <section class="grid gap-1" aria-label="文件">
    <button v-for="item in FILES" :key="item.file" type="button" class="side-row" @click="emit('open', item.file)">
      <FileText class="size-4 shrink-0 text-muted-foreground" />
      <span class="min-w-0 flex-1 truncate font-mono text-[13px]">{{ item.name }}</span>
      <span class="text-xs text-muted-foreground">{{ item.label }}</span>
    </button>
  </section>
</template>
<script setup lang="ts">
import { DocumentText as FileText } from "reicon-vue";

import type { MainBotFile } from "./MainBotEditor.vue";

/** The main bot's three files; each opens in its editor window (user's layout, 2026-12-02). */
const emit = defineEmits<{ open: [file: MainBotFile] }>();
const FILES = [
  { file: "persona", name: "SOUL.md", label: "人设" },
  { file: "memory", name: "MEMORY.md", label: "记忆" },
  { file: "agents", name: "AGENTS.md", label: "约定" },
] as const;
</script>
