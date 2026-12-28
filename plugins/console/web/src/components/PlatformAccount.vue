<template>
  <div class="grid min-w-0 gap-7">
    <SettingsGroup title="账号">
      <GroupRow v-if="entries.length > 1" title="切换账号" :icon="UsersRound">
        <PickerMenu v-model="selected" field :options="entries.map((item) => ({ value: item.path, label: item.label || item.key }))" :disabled="toggling" />
      </GroupRow>
      <GroupRow
        :title="accountId || (editor.state.loading ? '正在读取账号…' : `${platform.label}账号`)"
        :value="adapter ? ADAPTER_STATE[adapter.state] : entry?.enabled ? '未连接' : '未接入'"
        :tone="rowTone"
      >
        <template #icon
          ><span class="avatar" aria-hidden="true">{{ platform.label.slice(0, 1) }}</span></template
        >
      </GroupRow>
      <GroupRow v-if="adapter?.error" title="连接错误" :detail="adapter.error" :icon="TriangleAlert" icon-tone="danger" />
      <GroupRow v-if="!entry" :title="`接入${platform.label}`" :detail="canConnect ? undefined : '未配置接入服务'" :icon="Plug">
        <Button v-if="canConnect" variant="default" size="sm" :disabled="connecting || !writable" @click="emit('connect')">
          {{ connecting ? "正在准备…" : "开始接入" }}
        </Button>
      </GroupRow>
      <GroupRow v-if="entry && editor.state.config" title="连接" :icon="Power">
        <Switch aria-label="启用连接" :model-value="!!entry.enabled" :disabled="toggling || !writable || entry.locked" @update:model-value="toggle" />
      </GroupRow>
    </SettingsGroup>
  </div>
</template>
<script setup lang="ts">
import type { PlatformDefinition } from "@yesimbot/contracts/platforms";
import { Plug, Power, Danger as TriangleAlert, Users as UsersRound } from "reicon-vue";
import { computed, onBeforeUnmount, ref, watch } from "vue";

import type { PanelAdapter } from "../../../src/shared/panel";
import type { PluginConfigEntry } from "../../../src/shared/plugin-config";
import { api } from "../lib/api";
import { confirmDialog } from "../lib/dialog";
import { pluginError, pluginIdentity } from "../lib/plugin-config";
import { toast, toastErrors } from "../lib/toast";
import { ADAPTER_STATE, platformTone } from "../pages/platforms-model";
import { createConfigFieldsEditor } from "../state/config-fields";
import GroupRow from "./group/GroupRow.vue";
import SettingsGroup from "./group/SettingsGroup.vue";
import PickerMenu from "./PickerMenu.vue";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";

const props = defineProps<{
  platform: PlatformDefinition;
  entries: PluginConfigEntry[];
  adapters: PanelAdapter[];
  writable: boolean;
  /** This account may set the platform up from here (its connection does not exist yet). */
  canConnect?: boolean;
  connecting?: boolean;
}>();
const emit = defineEmits<{ connect: [] }>();
const selected = ref("");
const entry = computed(() => props.entries.find((item) => item.path === selected.value) ?? props.entries[0]);
const adapter = computed(() => props.adapters.find((item) => item.configPath === entry.value?.path) ?? props.adapters[0]);
// Nothing is edited here: the editor only reads the account and the config revision.
const editor = createConfigFieldsEditor([], { savedNotice: "" });
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
  editor.dispose();
});
toastErrors(
  () => editor.state.error,
  () => (editor.state.error = ""),
  () => editor.state.busy,
  () => (editor.state.config ? undefined : load),
);
const toggling = ref(false);

const accountId = computed(() => {
  const selfId = editor.state.config?.selfId;
  return typeof selfId === "string" ? selfId : undefined;
});
const rowTone = computed(() => {
  const tone = platformTone(adapter.value?.state);
  return tone === "ok" || tone === "warn" || tone === "danger" ? tone : "idle";
});

function load() {
  return editor.load(entry.value?.path ?? "");
}
watch(
  () => entry.value?.path,
  (path, previous) => {
    if (!path) return;
    // Enable/disable only renames the key (`~name`): the same account, so the page stays as it is.
    if (previous && pluginIdentity(path) === pluginIdentity(previous)) {
      editor.state.path = path;
      void editor.load(path, true);
      return;
    }
    void editor.load(path, false);
  },
  { immediate: true },
);
async function toggle() {
  const current = entry.value;
  if (!current || !editor.state.config || toggling.value) return;
  const enabled = !current.enabled;
  if (
    !enabled &&
    !(await confirmDialog({ title: `停用${props.platform.label}连接？`, message: "停用后将不再通过此账号收发消息。", confirmLabel: "停用", danger: true }))
  )
    return;
  toggling.value = true;
  try {
    const result = await api<{ path: string }>("/yesimbot/api/v1/plugins/enabled", { path: current.path, revision: editor.state.revision, enabled });
    if (disposed) return;
    selected.value = result.path;
    toast(enabled ? "连接已启用" : "连接已停用");
  } catch (error) {
    if (!disposed) toast(pluginError(error), "danger");
  } finally {
    if (!disposed) toggling.value = false;
  }
}
</script>
<style scoped>
@reference "../styles/app.css";

.avatar {
  @apply text-lg font-semibold;
  display: grid;
  place-items: center;
  width: 100%;
  height: 100%;
}
</style>
