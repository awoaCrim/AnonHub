<template>
  <div class="space-y-8">
    <!-- Who speaks here sits above the library it picks from, as a labelled row: alone, a bare picker said nothing. -->
    <div v-if="persona.canPick.value" class="flex min-h-10 items-center gap-3">
      <span class="side-row-title min-w-0 flex-1">此对话的角色</span>
      <PickerMenu v-model="roleValue" label="此对话的角色" :options="persona.roleOptions.value" :disabled="persona.changing.value || roleDirty">
        <span class="max-w-48 truncate text-sm text-muted-foreground">{{ roleShown }}</span>
      </PickerMenu>
    </div>
    <div ref="roleFiles">
      <ChatRoleEditor :persona="persona" :opened="opened === 'role'" @open="opened = 'role'" @close="opened = undefined" @dirty="roleDirty = $event" />
    </div>
    <div ref="memoryFiles"><MemoryPanel :opened="opened === 'memory'" @open="opened = 'memory'" @close="opened = undefined" /></div>
    <SubBots :computers="computers" />
  </div>
</template>
<script setup lang="ts">
import type { DeviceView } from "@yesimbot/contracts";
import { computed, nextTick, ref, watch } from "vue";

import type { WebPersona } from "../lib/web-persona";
import ChatRoleEditor from "./ChatRoleEditor.vue";
import MemoryPanel from "./MemoryPanel.vue";
import PickerMenu from "./PickerMenu.vue";
import SubBots from "./SubBots.vue";
const props = defineProps<{ persona: WebPersona; document?: "role" | "memory"; computers: DeviceView[] }>();
const opened = ref<"role" | "memory">();
const roleDirty = ref(false),
  roleFiles = ref<HTMLElement>(),
  memoryFiles = ref<HTMLElement>();
const roleValue = props.persona.roleValue;
/** 跟随设置 names the card it resolves to, the one the list marks 默认. */
const roleShown = computed(() => {
  const option = props.persona.roleOptions.value.find((item) => item.value === roleValue.value);
  return option?.value === "@settings" && option.note ? `${option.label} · ${option.note}` : (option?.label ?? "");
});
// Legacy links point at one section of this document library, without recreating separate tabs. Only a link that
// names a section scrolls to it: opening the panel scrolled to 角色卡 every time, and (before the chat layout clipped
// instead of hiding its overflow) dragged the whole chat up with it, leaving the bottom of the window blank.
watch(
  () => props.document,
  async (document) => {
    if (!document) return;
    await nextTick();
    if (!opened.value) (document === "memory" ? memoryFiles : roleFiles).value?.scrollIntoView?.({ block: "start" });
  },
  { immediate: true },
);
</script>
