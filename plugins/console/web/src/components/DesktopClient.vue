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
      help="bot 在你平时用的这个浏览器里做网页上的事，用的是你的登录状态；你没让它动的标签页，它不碰。第一次用之前要装 AnonHub 扩展：点「安装扩展」，在浏览器地址栏粘贴已复制的地址并打开，打开「开发人员模式」，再把弹出的 AnonHub-extension 文件夹拖进那个页面，或点「加载解压缩的扩展」选它。之后扩展随客户端更新。bot 操作网页时，浏览器顶部可能提示 AnonHub 正在调试，点「取消」会中断 bot 的操作。"
      :detail="browserState.path"
      :value="browserState.path ? undefined : '没有找到'"
      tone="danger"
      :icon="Compass"
      class="break-all"
    >
      <Button v-if="browserState.chosen" variant="ghost" size="sm" type="button" :disabled="locked" @click="autoBrowser">自动查找</Button>
      <Button variant="outline" size="sm" type="button" :disabled="locked" @click="chooseBrowser">更改</Button>
      <template v-if="browserState.installed === false && client.installExtension" #below>
        <div class="flex flex-wrap items-center justify-between gap-3">
          <span class="text-sm text-destructive">还没装扩展</span>
          <Button variant="outline" size="sm" type="button" @click="installExtension">安装扩展</Button>
        </div>
      </template>
    </GroupRow>
    <template v-if="addresses && client.setPassword">
      <GroupRow title="局域网地址" :value="addresses.length ? undefined : '未连上局域网'" :icon="Mobile" class="break-all">
        <template v-if="addresses.length" #detail>
          <span v-for="address in addresses" :key="address" class="block">{{ address }}</span>
        </template>
      </GroupRow>
      <GroupRow title="登录密码" :icon="KeyRound">
        <form class="flex items-center gap-2" @submit.prevent="savePassword">
          <Input
            v-model="password"
            class="w-40 max-w-full rounded-[10px] border-transparent bg-group-tile shadow-none dark:bg-group-tile"
            aria-label="登录密码"
            type="password"
            autocomplete="new-password"
            required
            maxlength="4096"
            :disabled="locked"
          />
          <Button variant="outline" size="sm" :disabled="locked || !password">保存</Button>
        </form>
      </GroupRow>
    </template>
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
import { Compass, Folder, Global, Key as KeyRound, Mobile, Power, Refresh } from "reicon-vue";
import { computed, onBeforeUnmount, ref } from "vue";

import { confirmDialog } from "../lib/dialog";
import { toast } from "../lib/toast";
import GroupRow from "./group/GroupRow.vue";
import SettingsGroup from "./group/SettingsGroup.vue";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Switch } from "./ui/switch";

/** 设置 → 平台 → 客户端: the desktop app's own settings, the same as its tray's, shown only in its window. */
const props = defineProps<{ client: DesktopClientBridge }>();
const state = ref<DesktopClientState>();
const pending = ref(false);
const locked = computed(() => !state.value || state.value.busy || pending.value);
const update = computed(() => state.value?.update);
const browserState = computed(() => state.value?.browser);
const addresses = computed(() => (state.value?.connection === "local" ? state.value.addresses : undefined));
const password = ref("");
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

async function run(action: () => Promise<DesktopClientState | void>, failure: string, done?: string): Promise<boolean> {
  if (locked.value) return false;
  pending.value = true;
  try {
    const next = await action();
    if (next) state.value = next;
    if (done) toast(done);
    return true;
  } catch {
    toast(failure, "danger");
    return false;
  } finally {
    pending.value = false;
  }
}
const setAutostart = (on: boolean) => run(() => props.client.setAutostart(on), "没能更改开机时启动", "已保存");
const chooseWorkspace = () => run(() => props.client.chooseWorkspace(), "没能更改工作目录");
const chooseBrowser = () => run(() => props.client.chooseBrowser!(), "bot 用不了这个程序，请选 Edge、Chrome 这类浏览器");
const installExtension = () => run(() => props.client.installExtension!(), "没能打开扩展文件夹", "扩展页地址已复制，粘贴到浏览器地址栏打开");
const autoBrowser = () => run(() => props.client.chooseBrowser!(true), "没能换浏览器");

const connect = () => run(() => props.client.connect(), "没能打开连接页面");
async function savePassword() {
  const typed = password.value;
  if ((await run(() => props.client.setPassword!(typed), "没能保存密码", "已保存")) && password.value === typed) password.value = "";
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
