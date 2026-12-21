<template>
  <div class="page grouped privacy-settings">
    <SecretVault />
    <template v-if="entry">
      <PluginSettings :path="entry.path" head />
      <SettingsGroup v-if="entry.enabled" label="模型渠道">
        <GroupRow title="模型渠道" :value="channels ?? ''" :tone="channels === '未选择' ? 'warn' : undefined" :to="settingsPages.models.path" />
      </SettingsGroup>
      <SettingsGroup v-if="entry.enabled && snapshot" title="最近 24 小时">
        <GroupRow v-for="item in snapshot.masked" :key="item.label" :title="item.label" :value="`${item.count} 个`" />
        <GroupRow v-if="!snapshot.masked.length" title="打码的值" value="无" />
        <GroupRow v-if="snapshot.lastAt" title="最近一次" :value="formatTime(snapshot.lastAt)" />
        <GroupRow v-if="snapshot.model" title="本地识别模型" :value="model.value" :tone="model.tone" />
      </SettingsGroup>
      <SettingsGroup v-if="entry.enabled" title="试一试" plain>
        <div class="preview">
          <Textarea v-model="draft" aria-label="试一试的文字" :maxlength="PRIVACY_PREVIEW_MAX" rows="4" placeholder="我的 key 是 sk-…" />
          <p v-if="failure" class="text-sm text-destructive" role="alert">{{ failure }}</p>
          <p v-else-if="result !== undefined && draft.trim()" class="result" aria-live="polite">{{ result }}</p>
        </div>
      </SettingsGroup>
    </template>
    <SettingsGroup v-else-if="plugins.data?.available.some((item) => item.name === PLUGIN)" label="隐私保护">
      <GroupRow title="隐私保护">
        <Button variant="outline" size="sm" class="rounded-full" :disabled="busy || !plugins.data.writable" @click="add">添加</Button>
      </GroupRow>
    </SettingsGroup>
    <SettingsGroup v-else-if="!plugins.data" label="隐私保护" aria-busy="true">
      <div class="grid gap-2 p-2"><Skeleton v-for="n in 3" :key="n" class="h-10" /></div>
    </SettingsGroup>
  </div>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";

import type { PluginsSnapshot } from "../../../src/shared/plugin-config";
import { PRIVACY_PREVIEW_MAX, PRIVACY_PREVIEW_PATH, type PrivacyPreview, type PrivacySnapshot } from "../../../src/shared/privacy";
import GroupRow from "../components/group/GroupRow.vue";
import SettingsGroup from "../components/group/SettingsGroup.vue";
import PluginSettings from "../components/PluginSettings.vue";
import SecretVault from "../components/SecretVault.vue";
import { Button } from "../components/ui/button";
import { Skeleton } from "../components/ui/skeleton";
import { Textarea } from "../components/ui/textarea";
import { api, ApiError } from "../lib/api";
import { formatTime } from "../lib/format";
import { addPluginInstance } from "../lib/plugin-actions";
import { flattenPlugins, pluginError } from "../lib/plugin-config";
import { toast } from "../lib/toast";
import { useTopic } from "../lib/use-topic";
import { settingsPages } from "../nav";
import { connectionName, requestModelSettings } from "../state/model-settings-state";

/**
 * 设置 → 隐私: the owner's credentials the model only sees by name, then the privacy extension's switch and settings, what
 * it masked lately, and a text as a request would send it.
 */
const PLUGIN = "yesimbot-privacy";
/** The preview follows the typing, after this pause. */
const PREVIEW_DELAY_MS = 400;

const plugins = useTopic<PluginsSnapshot>("plugins");
const entry = computed(() => flattenPlugins(plugins.data?.tree ?? []).find((item) => !item.group && item.name === PLUGIN));
const live = useTopic<PrivacySnapshot>("privacy", () => !!entry.value?.enabled);
const snapshot = computed(() => live.data ?? undefined);
const model = computed(() => {
  const state = snapshot.value?.model;
  if (state?.state === "ready") return { value: "就绪", tone: "ok" as const };
  if (state?.state === "failed") return { value: state.error ? `未能加载：${state.error}` : "未能加载", tone: "danger" as const };
  return { value: "加载中", tone: "idle" as const };
});

const busy = ref(false);
const draft = ref("");
const result = ref<string>();
const failure = ref("");
let disposed = false,
  generation = 0,
  timer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => {
  disposed = true;
  clearTimeout(timer);
});

/** The model connections that switched it on (模型 › 连接 › 高级 › 隐私保护): it masks nothing else. */
const channels = ref<string>();
void requestModelSettings()
  .then((settings) => {
    if (disposed) return;
    const names = settings.connections.filter((connection) => connection.enabled && connection.options.privacy).map(connectionName);
    channels.value = names.length ? names.join("、") : "未选择";
  })
  .catch(() => undefined);

watch(draft, (text) => {
  clearTimeout(timer);
  const token = ++generation;
  if (!text.trim()) {
    result.value = undefined;
    failure.value = "";
    return;
  }
  timer = setTimeout(async () => {
    try {
      const preview = await api<PrivacyPreview>(PRIVACY_PREVIEW_PATH, { text });
      if (disposed || token !== generation) return;
      result.value = preview.text;
      failure.value = "";
    } catch (cause) {
      if (disposed || token !== generation) return;
      // The server says why in a sentence (the local model could not load, say).
      failure.value = cause instanceof ApiError && cause.status === 503 ? cause.code : pluginError(cause);
    }
  }, PREVIEW_DELAY_MS);
});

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
<style scoped>
@reference "../styles/app.css";

.privacy-settings {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 28px;
}
.preview {
  display: grid;
  gap: 12px;
}
.preview :deep(textarea) {
  @apply rounded-[10px] border-transparent bg-group-tile shadow-none dark:bg-group-tile;
}
.result {
  @apply text-sm text-muted-foreground;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
