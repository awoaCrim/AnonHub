<template>
  <SettingsGroup label="客户端" :aria-busy="!state || state.busy">
    <GroupRow title="开机时启动" :icon="Power">
      <Switch aria-label="开机时启动" :model-value="state?.autostart ?? false" :disabled="locked" @update:model-value="setAutostart" />
    </GroupRow>
    <GroupRow title="工作目录" :detail="state?.workspace" :icon="Folder" class="break-all">
      <Button variant="outline" size="sm" type="button" :disabled="locked" @click="chooseWorkspace">更改</Button>
    </GroupRow>
    <GroupRow
      v-if="browserState && client.chooseBrowser"
      title="浏览器"
      :detail="browserState.path"
      :value="browserState.path ? undefined : '没有找到'"
      tone="danger"
      :icon="Compass"
      class="break-all"
    >
      <Button v-if="browserState.chosen" variant="ghost" size="sm" type="button" :disabled="locked" @click="autoBrowser">自动查找</Button>
      <Button variant="outline" size="sm" type="button" :disabled="locked" @click="chooseBrowser">更改</Button>
    </GroupRow>
    <GroupRow v-if="phone && client.setPhone && state?.connection === 'local'" title="手机连接" :icon="Mobile" class="break-all">
      <template v-if="phone.enabled" #detail>
        <span v-for="address in phone.addresses?.length ? phone.addresses : ['这台电脑没有连上局域网']" :key="address" class="block">{{ address }}</span>
        <span class="block">密码 {{ phone.password }}</span>
      </template>
      <Button v-if="phone.password" variant="ghost" size="sm" type="button" @click="copyPassword">复制密码</Button>
      <Switch aria-label="手机连接" :model-value="phone.enabled" :disabled="locked" @update:model-value="setPhone" />
    </GroupRow>
    <GroupRow title="连接网页" :detail="state && state.connection !== 'local' ? state.site : undefined" :icon="Global">
      <Button v-if="state?.connection === 'remote'" variant="outline" size="sm" type="button" :disabled="locked" @click="disconnect">断开</Button>
      <Button v-else variant="outline" size="sm" type="button" :disabled="locked" @click="connect">连接</Button>
    </GroupRow>
    <GroupRow v-if="update && client.update" title="版本" :detail="versionDetail" :icon="Refresh">
      <Button v-if="update.step === 'ready'" variant="outline" size="sm" type="button" :disabled="checking" @click="runUpdate">重启更新</Button>
      <Button v-else-if="update.step === 'available'" variant="outline" size="sm" type="button" :disabled="checking" @click="runUpdate">下载</Button>
      <Button v-else variant="outline" size="sm" type="button" :disabled="checking || update.step !== 'idle'" @click="runUpdate">检查更新</Button>
    </GroupRow>
  </SettingsGroup>
</template>
<script setup lang="ts">
import type { DesktopClientBridge, DesktopClientState } from "@yesimbot/contracts/platforms";
import { Compass, Folder, Global, Mobile, Power, Refresh } from "reicon-vue";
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
const update = computed(() => state.value?.update);
const browserState = computed(() => state.value?.browser);
const phone = computed(() => state.value?.phone);
const checking = ref(false);
const versionDetail = computed(() => {
  const u = update.value;
  if (!u) return undefined;
  const current = `v${u.version}`;
  if (u.step === "checking") return `${current} · 正在检查`;
  if (u.step === "downloading") return `${current} · 正在下载 v${u.latest}`;
  if (u.step === "ready") return `${current} · v${u.latest} 已下载`;
  if (u.step === "available") return `${current} · 有新版本 v${u.latest}`;
  return current;
});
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
const chooseBrowser = () => run(() => props.client.chooseBrowser!(), "这个程序没能作为浏览器启动");
const autoBrowser = () => run(() => props.client.chooseBrowser!(true), "没能换浏览器");
const setPhone = (on: boolean) => run(() => props.client.setPhone!(on), "没能更改手机连接");
const connect = () => run(() => props.client.connect(), "没能打开连接页面");
async function copyPassword() {
  try {
    await navigator.clipboard.writeText(phone.value?.password ?? "");
    toast("已复制");
  } catch {
    toast("没能复制", "danger");
  }
}

async function runUpdate() {
  const run = props.client.update;
  if (!run || checking.value) return;
  checking.value = true;
  try {
    if ((await run()) === "latest") toast("已是最新版本");
  } catch {
    toast("没能检查更新", "danger");
  } finally {
    checking.value = false;
  }
}
async function disconnect() {
  const ok = await confirmDialog({ title: "断开网页？", message: "这台电脑会从网站的账号里移除，窗口回到本机的 bot。", confirmLabel: "断开", danger: true });
  if (ok) await run(() => props.client.disconnect(), "没能断开网页");
}
</script>
