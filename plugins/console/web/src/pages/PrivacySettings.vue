<template>
  <div class="page grouped privacy-settings">
    <PluginSettings v-if="entry" :path="entry.path" head />
    <SettingsGroup v-else-if="plugins.data" label="隐私保护">
      <GroupRow title="隐私保护">
        <Button variant="outline" size="sm" class="rounded-full" :disabled="busy || !plugins.data.writable" @click="add">添加</Button>
      </GroupRow>
    </SettingsGroup>
    <SettingsGroup v-else label="隐私保护" aria-busy="true">
      <div class="grid gap-2 p-2"><Skeleton v-for="n in 3" :key="n" class="h-10" /></div>
    </SettingsGroup>
  </div>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";

import type { PluginsSnapshot } from "../../../src/shared/plugin-config";
import GroupRow from "../components/group/GroupRow.vue";
import SettingsGroup from "../components/group/SettingsGroup.vue";
import PluginSettings from "../components/PluginSettings.vue";
import { Button } from "../components/ui/button";
import { Skeleton } from "../components/ui/skeleton";
import { addPluginInstance } from "../lib/plugin-actions";
import { flattenPlugins, pluginError } from "../lib/plugin-config";
import { toast } from "../lib/toast";
import { useTopic } from "../lib/use-topic";

/** 设置 → 隐私: the privacy extension's switch and settings (what is masked before a model request leaves). */
const PLUGIN = "yesimbot-privacy";

const plugins = useTopic<PluginsSnapshot>("plugins");
const entry = computed(() => flattenPlugins(plugins.data?.tree ?? []).find((item) => !item.group && item.name === PLUGIN));
const busy = ref(false);
let disposed = false;
onBeforeUnmount(() => (disposed = true));

async function add() {
  if (busy.value || !plugins.data?.writable || !plugins.data.revision || entry.value) return;
  busy.value = true;
  try {
    await addPluginInstance(plugins.data.revision, PLUGIN);
    if (!disposed) toast("已添加「隐私保护」");
  } catch (error) {
    if (!disposed) toast(pluginError(error), "danger");
  } finally {
    if (!disposed) busy.value = false;
  }
}
</script>
