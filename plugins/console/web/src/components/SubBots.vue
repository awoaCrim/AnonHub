<template>
  <section class="space-y-4" aria-label="子 Bot">
    <LoadingRows v-if="!topic.data && !topic.failed" :count="2" label="正在读取子 Bot" />
    <p v-else-if="topic.failed && !topic.data" class="text-sm text-destructive" role="alert">暂时无法读取子 Bot，请稍后重试。</p>
    <div v-else class="arrive-list grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      <button v-for="bot in bots" :key="bot.name" type="button" class="bot-card" @click="edit(bot.name)">
        <SubBotAvatar :name="bot.name" :avatar="bot.avatar" style="--avatar-size: 40px" />
        <span class="grid min-w-0 flex-1 gap-1">
          <strong class="truncate text-sm font-semibold">{{ bot.name }}</strong>
          <span class="line-clamp-2 text-sm text-muted-foreground">{{ bot.duty }}</span>
        </span>
      </button>
      <button type="button" class="bot-card centred text-muted-foreground" @click="create">
        <span class="grid size-10 shrink-0 place-items-center rounded-full bg-muted"><Plus class="size-4" /></span>
        <span class="text-sm font-medium">新建子 Bot</span>
      </button>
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
import { Add as Plus } from "reicon-vue";
import { computed, ref } from "vue";

import type { SubBotsSnapshot } from "../../../src/shared/agents";
import { useTopic } from "../lib/use-topic";
import LoadingRows from "./LoadingRows.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import SubBotEditor from "./SubBotEditor.vue";

/** Every 子 bot of the instance as a card (user's layout, 2026-12-02); a card opens its files. */
defineProps<{ computers: DeviceView[] }>();
const topic = useTopic<SubBotsSnapshot>("agents");
const bots = computed(() => topic.data?.items ?? []);
const names = computed(() => bots.value.map((bot) => bot.name));
/** The name being edited; "" while making a new one. */
const editing = ref<string>();
const editingBot = computed(() => bots.value.find((bot) => bot.name === editing.value));
function edit(name: string) {
  editing.value = name;
}
function create() {
  editing.value = "";
}
</script>
<style scoped>
@reference "../styles/app.css";
.bot-card {
  @apply rounded-2xl bg-muted/50;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  min-width: 0;
  min-height: 88px;
  padding: 20px;
  text-align: left;
  transition: background-color var(--t-fast) ease;
}
.bot-card.centred {
  align-items: center;
}
.bot-card:hover {
  @apply bg-muted;
}
</style>
