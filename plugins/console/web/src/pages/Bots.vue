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
      <ScheduledTasks v-show="tab === 'schedules'" :scope="WEB_SCOPE" layout="list" />
    </div>
  </div>
</template>
<script setup lang="ts">
import type { DeviceView } from "@yesimbot/contracts";
import { Add as Plus } from "reicon-vue";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";

import BotCards from "../components/BotCards.vue";
import ScheduledTasks from "../components/ScheduledTasks.vue";
import { Button } from "../components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../components/ui/dropdown-menu";
import { loadDevices } from "../lib/devices";
import { toast } from "../lib/toast";
import { WEB_SCOPE } from "../lib/web-platform";
import { fullPage } from "../shell/page-width";

/**
 * Every bot of the instance, the main one first, and every schedule, whichever conversation it belongs to (user,
 * 2026-12-02), on two tabs under the page's own title (user's layout).
 */
const TABS = [
  { id: "bots", label: "全部 Bot" },
  { id: "schedules", label: "定时计划" },
] as const;
const tab = ref<(typeof TABS)[number]["id"]>("bots");
const list = ref<{ create: (kind: "bot" | "sub") => void }>();
/** What a new bot can be given. */
const devices = ref<DeviceView[]>([]);
const computers = computed(() => devices.value.filter((device) => !device.revokedAt));
onMounted(async () => {
  fullPage.value = true;
  try {
    devices.value = (await loadDevices()).devices;
  } catch {
    toast("暂时无法读取电脑，请稍后重试。", "danger");
  }
});
onBeforeUnmount(() => (fullPage.value = false));
</script>
<style scoped>
.hub {
  height: 100%;
  overflow-y: auto;
  padding: 36px 56px;
}
@media (max-width: 900px) {
  .hub {
    padding: 24px 16px;
  }
}
</style>
