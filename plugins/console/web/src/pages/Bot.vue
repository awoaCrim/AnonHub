<template>
  <div class="bot-page">
    <div class="view-enter mx-auto grid w-full max-w-4xl gap-8">
      <Button variant="ghost" size="sm" class="-ml-3 justify-self-start rounded-full text-muted-foreground" as-child
        ><RouterLink :to="pages.bots.path"><ArrowLeft />{{ pages.bots.label }}</RouterLink></Button
      >
      <LoadingRows v-if="!topic.data && !topic.failed" label="正在读取 Bot" />
      <p v-else-if="!topic.data" class="text-sm text-destructive" role="alert">暂时无法读取 Bot，请稍后重试。</p>
      <p v-else-if="!bot" class="text-sm text-muted-foreground">没有这个 Bot。</p>
      <template v-else>
        <header class="flex flex-wrap items-center gap-x-4 gap-y-5">
          <BotAvatar v-if="bot.main" class="rounded-full" style="--avatar-size: 64px" />
          <SubBotAvatar v-else :name="bot.name" :title="bot.title" :avatar="bot.avatar" :engine="bot.engine" style="--avatar-size: 64px" />
          <div class="grid min-w-0 flex-1 gap-1 max-sm:basis-2/3">
            <h1 class="truncate text-xl font-semibold tracking-tight">{{ bot.title || bot.name }}</h1>
            <p v-if="about" class="truncate text-sm text-muted-foreground">
              {{ about }}<span v-if="computer && !computer.online" class="ml-2 text-destructive">离线</span>
            </p>
          </div>
          <div class="flex gap-2">
            <Button size="sm" class="rounded-lg" as-child
              ><RouterLink :to="{ path: pages.home.path, query: bot.main ? {} : { ask: bot.name } }">{{ bot.main ? "单聊" : "派活" }}</RouterLink></Button
            >
            <Button variant="outline" size="sm" class="rounded-lg" @click="editing = true">设置</Button>
          </div>
        </header>
        <FoldText v-if="bot.duty" :key="bot.name"><ChatMarkdown class="text-sm" :text="bot.duty" /></FoldText>
        <div class="grid gap-6">
          <nav class="hub-tabs" role="tablist" :aria-label="bot.title || bot.name">
            <button
              v-for="item in tabs"
              :key="item.id"
              type="button"
              role="tab"
              class="hub-tab"
              :class="{ active: tab === item.id }"
              :aria-selected="tab === item.id"
              @click="tab = item.id"
            >
              {{ item.label }}
            </button>
          </nav>
          <TaskPanel v-show="tab === 'work'" :agent="agent" />
          <BotSessions v-if="!bot.main" v-show="tab === 'sessions'" :sessions="bot.sessions ?? []" />
          <ScheduledTasks v-show="tab === 'schedules'" :scope="WEB_SCOPE" :agent="agent" layout="list" />
        </div>
      </template>
    </div>
    <CharacterEditor v-if="bot && isCharacter" :open="editing" :bot="bot.character ? bot : undefined" @close="editing = false" @removed="leave" />
    <SubBotEditor
      v-else-if="bot"
      :open="editing"
      :bot="bot"
      :names="[]"
      :tools="topic.data?.tools ?? []"
      :models="topic.data?.models ?? []"
      :computers="computers"
      @close="editing = false"
      @removed="leave"
    />
  </div>
</template>
<script setup lang="ts">
import type { DeviceView } from "@yesimbot/contracts";
import { ArrowLeft } from "reicon-vue";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";

import type { BotsSnapshot, BotView } from "../../../src/shared/agents";
import BotSessions from "../components/BotSessions.vue";
import CharacterEditor from "../components/CharacterEditor.vue";
import ChatMarkdown from "../components/ChatMarkdown.vue";
import FoldText from "../components/FoldText.vue";
import LoadingRows from "../components/LoadingRows.vue";
import ScheduledTasks from "../components/ScheduledTasks.vue";
import SubBotAvatar from "../components/SubBotAvatar.vue";
import SubBotEditor from "../components/SubBotEditor.vue";
import TaskPanel from "../components/TaskPanel.vue";
import { Button } from "../components/ui/button";
import { loadDevices } from "../lib/devices";
import { useConversationNames } from "../lib/use-conversation-names";
import { useTopic } from "../lib/use-topic";
import { WEB_SCOPE } from "../lib/web-platform";
import { pages } from "../nav";
import BotAvatar from "../shell/BotAvatar.vue";
import { fullPage } from "../shell/page-width";

/**
 * One bot at its desk (user, 2026-12-29): what it is responsible for, what it is doing and did, its sessions and its
 * plans. 派活 opens the private chat with the main bot, which hands the work over and checks what comes back. What the
 * bot is made of is under 设置.
 */
const route = useRoute(),
  router = useRouter();
const topic = useTopic<BotsSnapshot>("agents");
const conversationOf = useConversationNames();
const name = computed(() => String(route.params.name ?? ""));
const bot = computed((): BotView | undefined => {
  const found = topic.data?.items.find((item) => item.name === name.value);
  // A main bot without a card is none of the listed ones.
  return (
    found ?? (name.value && topic.data?.main === name.value ? { name: name.value, main: true, duty: "", persona: "", tools: [], updatedAt: 0 } : undefined)
  );
});
const isCharacter = computed(() => !!bot.value?.main || !!bot.value?.character);
/** Whose work and plans show: the main bot's are those that name no bot. */
const agent = computed(() => (bot.value?.main ? "" : name.value));
const TABS = [
  { id: "work", label: "活动" },
  { id: "sessions", label: "会话" },
  { id: "schedules", label: "定时计划" },
] as const;
const tabs = computed(() => TABS.filter((item) => item.id !== "sessions" || !bot.value?.main));
const tab = ref<(typeof TABS)[number]["id"]>("work");
const editing = ref(false);
watch(name, () => {
  tab.value = "work";
  editing.value = false;
});
const devices = ref<DeviceView[]>([]);
const computers = computed(() => devices.value.filter((device) => !device.revokedAt));
const computer = computed(() => computers.value.find((device) => device.deviceId === bot.value?.computer));
const about = computed(() => {
  const shown = bot.value;
  if (!shown || shown.main) return "";
  return [shown.title ? shown.name : "", shown.shared ? "全实例共用" : shown.home ? conversationOf(shown.home) : "", computer.value?.name]
    .filter(Boolean)
    .join(" · ");
});
function leave() {
  void router.replace(pages.bots.path);
}
onMounted(async () => {
  fullPage.value = true;
  try {
    devices.value = (await loadDevices()).devices;
  } catch {
    // Without the list its computer goes unnamed; choosing another needs the page again.
  }
});
onBeforeUnmount(() => (fullPage.value = false));
</script>
<style scoped>
.bot-page {
  height: 100%;
  overflow-y: auto;
  padding: 28px 56px 36px;
}
@media (max-width: 900px) {
  .bot-page {
    padding: 16px 16px 24px;
  }
}
</style>
