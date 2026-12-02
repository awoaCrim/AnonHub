<template>
  <!-- Each panel fades in when it is shown again (a v-show restart replays the animation). -->
  <div v-show="panel === 'tasks'" class="arrive space-y-8">
    <TaskPanel :conversation="conversation" :agents="group?.members" :avatars="avatars" />
    <ScheduledTasks v-if="conversation" :scope="scheduleScope" :agents="group?.members" :avatars="avatars" />
  </div>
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
  <!-- The first tab follows what is open: the bot's own files, or a group's members. -->
  <div v-show="panel === 'files'" class="arrive">
    <section v-if="group" class="space-y-2" aria-label="成员">
      <header class="flex items-center gap-1">
        <h3 class="mr-auto text-lg font-semibold">成员</h3>
        <Button variant="ghost" size="icon-sm" class="rounded-full text-muted-foreground" aria-label="增减成员" @click="emit('manage-group')"
          ><Plus class="size-4"
        /></Button>
      </header>
      <p v-if="!group.members.length" class="px-2 text-sm text-muted-foreground">暂无成员</p>
      <div v-else class="grid gap-1">
        <button v-for="name in group.members" :key="name" type="button" class="side-row" :disabled="!bots[name]" @click="emit('edit-bot', name)">
          <SubBotAvatar :name="name" :avatar="bots[name]?.avatar" />
          <span class="grid min-w-0 flex-1">
            <strong class="side-row-title">{{ name }}</strong>
            <span class="truncate text-xs text-muted-foreground">{{ bots[name]?.duty ?? "已删除" }}</span>
          </span>
        </button>
      </div>
    </section>
    <ChatFiles v-show="!group" :persona="persona" :document="document" />
  </div>
</template>
<script setup lang="ts">
import type { DeviceView } from "@yesimbot/contracts";
import { WEB_CHAT, webChatUser } from "@yesimbot/contracts/platforms";
import { Add as Plus, ArrowLeft, Monitor, Setting2 as Settings2, X } from "reicon-vue";
import { computed } from "vue";

import type { BotGroup, SubBot } from "../../../src/shared/agents";
import type { WebPersona } from "../lib/web-persona";
import ChatFiles from "./ChatFiles.vue";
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
  persona: WebPersona;
  document?: "role" | "memory";
  conversation?: { id?: string; channel: string; session?: string };
  /** The group being shown instead of the private chat, with every 子 bot by name. */
  group?: BotGroup;
  bots: Record<string, SubBot | undefined>;
}>();
const emit = defineEmits<{ back: []; close: []; "edit-bot": [name: string]; "manage-group": [] }>();
const avatars = computed(() => Object.fromEntries(Object.entries(props.bots).map(([name, bot]) => [name, bot?.avatar])));
// A string first: a new chat snapshot with the same conversation keeps the same scope object.
const conversationId = computed(() => props.conversation?.id ?? "");
const scheduleScope = computed(() => ({ platform: "web", type: "direct", selfId: WEB_CHAT.selfId, channelId: webChatUser(conversationId.value) }));
</script>
