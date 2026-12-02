<template>
  <div class="page">
    <div class="view-enter mx-auto grid w-full max-w-2xl gap-12">
      <SubBots :computers="computers" />
      <ScheduledTasks :scope="SCOPE" />
    </div>
  </div>
</template>
<script setup lang="ts">
import type { DeviceView } from "@yesimbot/contracts";
import { WEB_CHAT, webChatUser } from "@yesimbot/contracts/platforms";
import { computed, onMounted, ref } from "vue";

import ScheduledTasks from "../components/ScheduledTasks.vue";
import SubBots from "../components/SubBots.vue";
import { loadDevices } from "../lib/devices";

/**
 * Every 子 bot of the instance and every schedule, whichever conversation it belongs to (user, 2026-12-02). The
 * schedule list is the web chat's own, which already shows the whole instance.
 */
const SCOPE = { platform: "web", type: "direct", selfId: WEB_CHAT.selfId, channelId: webChatUser("") };
const devices = ref<DeviceView[]>([]);
const computers = computed(() => devices.value.filter((device) => !device.revokedAt));
onMounted(async () => {
  try {
    devices.value = (await loadDevices()).devices;
  } catch {
    // Without the list a 子 bot's computer shows as it is set; choosing another needs the page again.
  }
});
</script>
