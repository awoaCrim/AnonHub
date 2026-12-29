<template>
  <!-- Each panel fades in when it is shown again (a v-show restart replays the animation). -->
  <div v-show="panel === 'tasks'" class="arrive">
    <TaskPanel :conversation="conversation" :group="group?.id" :group-titles="group ? undefined : titles" :avatars="avatars" />
  </div>
  <div v-show="schedulesShown" class="arrive" :class="{ 'mt-8': group }">
    <ScheduledTasks v-if="conversation" ref="schedules" :scope="scheduleScope" :group="group?.id" :avatars="avatars" />
  </div>
  <section v-if="group" v-show="panel === 'bots'" class="arrive" aria-label="群里的 Bot">
    <button type="button" class="side-row" @click="emit('manage-group')">
      <span class="side-row-icon bg-muted" aria-hidden="true"><Plus class="size-4" /></span>
      <strong class="plain-title">增减成员</strong>
    </button>
    <button v-for="name in group.members" :key="name" type="button" class="side-row" :disabled="!bots[name]" @click="emit('edit-bot', name)">
      <SubBotAvatar :name="name" v-bind="avatars[name]" />
      <span class="grid min-w-0 flex-1 text-left">
        <strong class="plain-title">{{ name }}</strong>
        <span class="truncate text-xs text-muted-foreground">{{ bots[name] ? bots[name].title || bots[name].duty : "已删除" }}</span>
      </span>
    </button>
  </section>
  <!-- The computer window has one bar: back, the computer and its tools, settings and close; the screen takes the rest. -->
  <div v-show="panel === 'computer'" class="arrive flex h-full min-h-0 flex-col gap-3">
    <ComputerScreen v-if="computers.length" :active="visible && panel === 'computer'" :computers="computers" :preferred-device-id="preferredDeviceId" embedded>
      <template #lead
        ><Button variant="ghost" size="icon-sm" class="rounded-full" aria-label="返回右栏" @click="emit('back')"><ArrowLeft class="size-4" /></Button
      ></template>
      <template #actions>
        <Button variant="ghost" size="icon-sm" class="rounded-full" as-child
          ><RouterLink to="/settings/computer" aria-label="管理电脑" title="管理电脑"><Settings2 class="size-4" /></RouterLink></Button
        ><Button variant="ghost" size="icon-sm" class="rounded-full" aria-label="收起右栏" @click="emit('close')"><X class="size-4" /></Button>
      </template>
    </ComputerScreen>
    <template v-else>
      <div class="flex min-h-8 items-center gap-2">
        <Button variant="ghost" size="icon-sm" class="rounded-full" aria-label="返回右栏" @click="emit('back')"><ArrowLeft class="size-4" /></Button>
        <h2 class="flex-1 text-sm font-medium">电脑</h2>
        <Button variant="ghost" size="icon-sm" class="rounded-full" as-child
          ><RouterLink to="/settings/computer" aria-label="管理电脑" title="管理电脑"><Settings2 class="size-4" /></RouterLink></Button
        ><Button variant="ghost" size="icon-sm" class="rounded-full" aria-label="收起右栏" @click="emit('close')"><X class="size-4" /></Button>
      </div>
      <div class="flex min-h-64 flex-1 flex-col items-center justify-center gap-3 text-center">
        <span class="grid size-12 place-items-center rounded-xl bg-muted"><Monitor class="size-6 text-muted-foreground" /></span>
        <p v-if="devicesLoading" class="text-sm text-muted-foreground" role="status">正在读取电脑…</p>
        <h3 v-else-if="!devicesError" class="font-medium">当前使用内置沙箱</h3>
      </div>
    </template>
    <p v-if="devicesError" class="text-sm text-destructive" role="alert">{{ devicesError }}</p>
  </div>
</template>
<script setup lang="ts">
import type { DeviceView } from "@yesimbot/contracts";
import { WEB_CHAT, webChatUser } from "@yesimbot/contracts/platforms";
import { Add as Plus, ArrowLeft, Monitor, Setting2 as Settings2, X } from "reicon-vue";
import { computed, ref, watch } from "vue";

import type { BotGroup, BotView } from "../../../src/shared/agents";
import type { ChatPanel } from "./ChatSidebar.vue";
import ComputerScreen from "./ComputerScreen.vue";
import ScheduledTasks from "./ScheduledTasks.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import TaskPanel from "./TaskPanel.vue";
import { Button } from "./ui/button";
const props = defineProps<{
  panel: ChatPanel;
  visible: boolean;
  computers: DeviceView[];
  devicesLoading?: boolean;
  devicesError?: string;
  preferredDeviceId?: string;
  conversation?: { id?: string; channel: string; session?: string };
  /** The group being shown instead of the private chat, with every 子 bot by name. */
  group?: BotGroup;
  groups: BotGroup[];
  /** The bot is answering: what it did to its schedules shows when it is done. */
  busy?: boolean;
  bots: Record<string, BotView | undefined>;
}>();
const emit = defineEmits<{ back: []; close: []; "edit-bot": [name: string]; "manage-group": [] }>();
/** A group's schedules are listed under its work. */
const schedulesShown = computed(() => props.panel === (props.group ? "tasks" : "schedules"));
const titles = computed(() => Object.fromEntries(props.groups.map((group) => [group.id, group.title])));
const avatars = computed(() =>
  Object.fromEntries(Object.entries(props.bots).map(([name, bot]) => [name, bot && { avatar: bot.avatar, engine: bot.engine, title: bot.title }])),
);
// A string first: a new chat snapshot with the same conversation keeps the same scope object.
const conversationId = computed(() => props.conversation?.id ?? "");
const scheduleScope = computed(() => ({ platform: "web", type: "direct", selfId: WEB_CHAT.selfId, channelId: webChatUser(conversationId.value) }));
const schedules = ref<InstanceType<typeof ScheduledTasks>>();
// In a group the members' work changes `bots`: a plan one of them made there shows when it is made.
watch([() => props.visible && schedulesShown.value, () => props.busy, () => props.group && props.bots], ([shown, busy]) => {
  if (shown && !busy) schedules.value?.reload();
});
</script>
