<template>
  <section aria-label="子 Bot">
    <LoadingRows v-if="!topic.data && !topic.failed" :count="2" label="正在读取子 Bot" />
    <p v-else-if="topic.failed && !topic.data" class="text-sm text-destructive" role="alert">暂时无法读取子 Bot，请稍后重试。</p>
    <p v-else-if="!bots.length" class="arrive text-sm text-muted-foreground">暂无子 Bot</p>
    <div v-else class="arrive-list grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <article v-for="bot in bots" :key="bot.name" class="bot-card">
        <div class="flex items-center gap-3">
          <SubBotAvatar :name="bot.name" :avatar="bot.avatar" style="--avatar-size: 40px" />
          <div class="grid min-w-0 flex-1">
            <strong class="truncate text-sm font-semibold">{{ bot.name }}</strong>
            <span class="truncate text-xs text-muted-foreground">{{ bot.duty }}</span>
          </div>
        </div>
        <p class="truncate font-mono text-[11px] text-muted-foreground">SOUL.md · MEMORY.md · AGENTS.md</p>
        <Button size="sm" class="w-full rounded-lg" @click="editing = bot.name">编辑文件</Button>
      </article>
    </div>
    <SubBotEditor
      :open="editing !== undefined"
      :bot="editingBot"
      :names="names"
      :tools="topic.data?.tools ?? []"
      :computers="computers"
      @close="editing = undefined"
    />
  </section>
</template>
<script setup lang="ts">
import type { DeviceView } from "@yesimbot/contracts";
import { computed, ref } from "vue";

import type { SubBotsSnapshot } from "../../../src/shared/agents";
import { useTopic } from "../lib/use-topic";
import LoadingRows from "./LoadingRows.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import SubBotEditor from "./SubBotEditor.vue";
import { Button } from "./ui/button";

/** Every 子 bot of the instance as a card (user's layout, 2026-12-02); a card opens its files. */
defineProps<{ computers: DeviceView[] }>();
const topic = useTopic<SubBotsSnapshot>("agents");
const bots = computed(() => topic.data?.items ?? []);
const names = computed(() => bots.value.map((bot) => bot.name));
/** The name being edited; "" while making a new one. */
const editing = ref<string>();
const editingBot = computed(() => bots.value.find((bot) => bot.name === editing.value));
defineExpose({ create: () => (editing.value = "") });
</script>
<style scoped>
.bot-card {
  display: grid;
  gap: 12px;
  min-width: 0;
  padding: 20px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: color-mix(in srgb, var(--surface-2) 45%, var(--bg));
}
</style>
