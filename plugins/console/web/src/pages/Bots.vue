<template>
  <div class="hub">
    <div class="view-enter mx-auto grid w-full max-w-4xl gap-7">
      <header class="flex items-center justify-between gap-4">
        <h1 class="text-xl font-semibold tracking-tight">Bot 与计划</h1>
        <DropdownMenu v-if="tab === 'bots'">
          <DropdownMenuTrigger as-child
            ><Button variant="outline" size="sm" class="rounded-lg"><Plus class="size-3.5" />新建 Bot</Button></DropdownMenuTrigger
          >
          <DropdownMenuContent align="end" :side-offset="8" class="rounded-xl p-2">
            <DropdownMenuItem @select="list?.create('bot')">普通 Bot</DropdownMenuItem>
            <DropdownMenuItem @select="list?.create('sub')">子 Bot</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>
      <nav class="hub-tabs" role="tablist" aria-label="Bot 与计划">
        <button
          v-for="item in TABS"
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
      <BotCards v-show="tab === 'bots'" ref="list" :computers="computers" />
      <ScheduledTasks v-show="tab === 'schedules'" :scope="SCOPE" layout="list" />
    </div>
  </div>
</template>
<script setup lang="ts">
import type { DeviceView } from "@yesimbot/contracts";
import { WEB_CHAT, webChatUser } from "@yesimbot/contracts/platforms";
import { Add as Plus } from "reicon-vue";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

import BotCards from "../components/BotCards.vue";
import ScheduledTasks from "../components/ScheduledTasks.vue";
import { Button } from "../components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../components/ui/dropdown-menu";
import { loadDevices } from "../lib/devices";
import { fullPage } from "../shell/page-width";

/**
 * Every bot of the instance, the main one first, and every schedule, whichever conversation it belongs to (user,
 * 2026-12-02), on two tabs under the page's own title (user's layout).
 */
const SCOPE = { platform: "web", type: "direct", selfId: WEB_CHAT.selfId, channelId: webChatUser("") };
const TABS = [
  { id: "bots", label: "全部 Bot" },
  { id: "schedules", label: "定时计划" },
] as const;
const tab = ref<(typeof TABS)[number]["id"]>("bots");
const list = ref<{ create: (kind: "bot" | "sub") => void }>();
const devices = ref<DeviceView[]>([]);
const computers = computed(() => devices.value.filter((device) => !device.revokedAt));
onMounted(async () => {
  fullPage.value = true;
  try {
    devices.value = (await loadDevices()).devices;
  } catch {
    // Without the list a 子 bot's computer shows as it is set; choosing another needs the page again.
  }
});
onBeforeUnmount(() => (fullPage.value = false));
</script>
<style scoped>
@reference "../styles/app.css";
.hub {
  height: 100%;
  overflow-y: auto;
  padding: 36px 56px;
}
.hub-tabs {
  display: flex;
  gap: 24px;
  border-bottom: 1px solid var(--line);
}
.hub-tab {
  @apply text-muted-foreground;
  margin-bottom: -1px;
  padding-bottom: 10px;
  border-bottom: 2px solid transparent;
  font-size: 13px;
  font-weight: 500;
}
.hub-tab.active {
  @apply text-foreground;
  border-bottom-color: var(--text);
}
@media (max-width: 900px) {
  .hub {
    padding: 24px 16px;
  }
}
</style>
