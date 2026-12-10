<template>
  <SettingsGroup label="客户端" :aria-busy="!state || state.busy">
    <GroupRow title="开机时启动" :icon="Power">
      <Switch aria-label="开机时启动" :model-value="state?.autostart ?? false" :disabled="locked" @update:model-value="setAutostart" />
    </GroupRow>
    <GroupRow title="工作目录" :detail="state?.workspace" :icon="Folder" class="break-all">
      <Button variant="outline" size="sm" type="button" :disabled="locked" @click="chooseWorkspace">更改</Button>
    </GroupRow>
    <GroupRow title="连接网页" :detail="state && state.connection !== 'local' ? state.site : undefined" :icon="Global">
      <Button v-if="state?.connection === 'remote'" variant="outline" size="sm" type="button" :disabled="locked" @click="disconnect">断开</Button>
      <Button v-else variant="outline" size="sm" type="button" :disabled="locked" @click="connect">连接</Button>
    </GroupRow>
  </SettingsGroup>
</template>
<script setup lang="ts">
import type { DesktopClientBridge, DesktopClientState } from "@yesimbot/contracts/platforms";
import { Folder, Global, Power } from "reicon-vue";
import { computed, onBeforeUnmount, ref } from "vue";

import { confirmDialog } from "../lib/dialog";
import { toast } from "../lib/toast";
import GroupRow from "./group/GroupRow.vue";
import SettingsGroup from "./group/SettingsGroup.vue";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";

/** 设置 → 平台 → 客户端: the desktop app's own settings, the same as its tray's, shown only in its window. */
const props = defineProps<{ client: DesktopClientBridge }>();
const state = ref<DesktopClientState>();
const pending = ref(false);
const locked = computed(() => !state.value || state.value.busy || pending.value);
const stop = props.client.onState((next) => (state.value = next));
onBeforeUnmount(stop);
void props.client.state().then(
  (next) => (state.value = next),
  () => toast("没能读取客户端设置", "danger"),
);

async function run(action: () => Promise<DesktopClientState | void>, failure: string, done?: string) {
  if (locked.value) return;
  pending.value = true;
  try {
    const next = await action();
    if (next) state.value = next;
    if (done) toast(done);
  } catch {
    toast(failure, "danger");
  } finally {
    pending.value = false;
  }
}
const setAutostart = (on: boolean) => run(() => props.client.setAutostart(on), "没能更改开机时启动", "已保存");
const chooseWorkspace = () => run(() => props.client.chooseWorkspace(), "没能更改工作目录");
const connect = () => run(() => props.client.connect(), "没能打开连接页面");
async function disconnect() {
  const ok = await confirmDialog({ title: "断开网页？", message: "这台电脑会从网站的账号里移除，窗口回到本机的 bot。", confirmLabel: "断开", danger: true });
  if (ok) await run(() => props.client.disconnect(), "没能断开网页");
}
</script>
