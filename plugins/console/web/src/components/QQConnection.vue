<template>
  <div class="grid min-w-0 gap-7">
    <SettingsGroup v-if="connection && !session.state.features.local" label="接入方式">
      <GroupRow title="接入方式" :icon="Plug">
        <Segmented :model-value="connection.mode" :options="MODES" label="接入方式" :disabled="busy" @update:model-value="change" />
      </GroupRow>
    </SettingsGroup>
    <QQAccount v-if="connection?.mode === 'builtin'" />
    <template v-else-if="connection?.mode === 'external'">
      <SettingsGroup title="账号">
        <GroupRow title="QQ 账号" :value="adapter ? ADAPTER_STATE[adapter.state] : '未连接'" :tone="platformTone(adapter?.state) || 'idle'" :icon="User" />
        <GroupRow v-if="adapter?.error" title="连接错误" :detail="adapter.error" :icon="Danger" icon-tone="danger" />
      </SettingsGroup>
      <SettingsGroup title="反向 WebSocket">
        <GroupRow v-for="field in fields" :key="field.title" :title="field.title" :icon="field.icon">
          <Button variant="outline" size="sm" @click="copy(field)">复制</Button>
          <template #below
            ><Input :class="FIELD" readonly :aria-label="field.title" :value="field.value" @focus="($event.target as HTMLInputElement).select()"
          /></template>
        </GroupRow>
      </SettingsGroup>
    </template>
  </div>
</template>
<script setup lang="ts">
import { Danger, Key, Link, Plug, User, type IconComponent } from "reicon-vue";
import { computed, onMounted, ref } from "vue";

import type { PanelAdapter } from "../../../src/shared/panel";
import type { QQConnection } from "../../../src/shared/qq";
import { useSession } from "../context";
import { api } from "../lib/api";
import { toast, toastErrors } from "../lib/toast";
import { ADAPTER_STATE, platformTone } from "../pages/platforms-model";
import GroupRow from "./group/GroupRow.vue";
import Segmented from "./group/Segmented.vue";
import SettingsGroup from "./group/SettingsGroup.vue";
import QQAccount from "./QQAccount.vue";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

const session = useSession();

/**
 * QQ through the built-in NapCat (its login page) or an external OneBot 11 implementation, which dials this site's
 * reverse WebSocket with the token (user, 2026-12-01). The desktop app has only the external one (user, 2026-12-08).
 */
const props = defineProps<{ adapters: PanelAdapter[] }>();
const MODES = [
  { value: "builtin", label: "内置" },
  { value: "external", label: "外部" },
] as const;
const FIELD = "rounded-[10px] border-transparent bg-group-tile font-mono text-xs shadow-none dark:bg-group-tile";
const PATH = "/yesimbot/qq/connection";

const connection = ref<QQConnection>();
const busy = ref(false);
const error = ref("");
toastErrors(
  error,
  () => (error.value = ""),
  busy,
  () => (connection.value ? undefined : () => void load()),
);
const adapter = computed(() => props.adapters.find((item) => item.enabled) ?? props.adapters[0]);
const fields = computed((): { title: string; icon: IconComponent; value: string }[] => {
  const { path, token } = connection.value ?? {};
  if (!path || !token) return [];
  const url = new URL(path, location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return [
    { title: "地址", icon: Link, value: url.href },
    { title: "令牌", icon: Key, value: token },
  ];
});

async function load() {
  try {
    connection.value = await api<QQConnection>(PATH, undefined, { fresh: true });
    // The desktop app has no NapCat of its own: its QQ is always an external client.
    if (session.state.features.local && connection.value.mode !== "external") await change("external");
  } catch {
    error.value = "无法读取 QQ 的接入方式，请刷新页面。";
  }
}
onMounted(load);

async function change(mode: QQConnection["mode"]) {
  if (busy.value || mode === connection.value?.mode) return;
  busy.value = true;
  try {
    connection.value = await api<QQConnection>(PATH, { mode });
    error.value = "";
  } catch {
    error.value = mode === "external" ? "切换到外部失败，仍使用内置 QQ。" : "切换回内置 QQ 失败，请重试。";
  } finally {
    busy.value = false;
  }
}

async function copy(field: { title: string; value: string }) {
  try {
    await navigator.clipboard.writeText(field.value);
    toast(`${field.title}已复制`);
  } catch {
    error.value = `复制失败，请手动复制${field.title}。`;
  }
}
</script>
