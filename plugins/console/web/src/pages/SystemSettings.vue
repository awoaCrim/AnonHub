<template>
  <div class="page grouped system-settings">
    <System v-if="session.state.role === 'owner'"><GroupRow title="提示词" :icon="FileText" clickable @open="promptOpen = true" /></System>
    <SettingsGroup v-else title="运行"><GroupRow title="提示词" :icon="FileText" clickable @open="promptOpen = true" /></SettingsGroup>
    <SettingsSubpage v-model:open="promptOpen" title="提示词" dialog-class="sm:max-w-4xl"><PromptOverview /></SettingsSubpage>
  </div>
</template>
<script setup lang="ts">
import { DocumentText as FileText } from "reicon-vue";
import { ref, watch } from "vue";
import { useRoute } from "vue-router";

import GroupRow from "../components/group/GroupRow.vue";
import SettingsGroup from "../components/group/SettingsGroup.vue";
import PromptOverview from "../components/PromptOverview.vue";
import SettingsSubpage from "../components/SettingsSubpage.vue";
import { useSession } from "../context";
import System from "./System.vue";

/** 设置 → 日志: the host's memory, how it runs and its live log for the owner; the prompt for everyone. */
const session = useSession();
/** 提示词 is a diagnostic view, so it lives here (user, 2026-11-17); `section=prompt` opens it. */
const route = useRoute();
const promptOpen = ref(false);
watch(
  () => route.query.section,
  (section) => {
    promptOpen.value = section === "prompt";
  },
  { immediate: true },
);
</script>
