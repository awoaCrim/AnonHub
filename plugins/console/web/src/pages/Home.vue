<template>
  <div class="web-home">
    <div class="chat-main">
      <!-- One bar over the messages (user's layout, 2026-12-02): what is shown, and the side panel's toggle, which sits
           in the phone's top bar instead. -->
      <header class="chat-head">
        <ChannelSwitcher v-if="!phone" :bot-name="bot.name" :groups="groups" :selected="group?.id ?? ''" @select="selectGroup" @create="creatingGroup = true" />
        <span id="chat-head-actions" class="ml-auto flex"></span>
      </header>
      <!-- On a phone the switcher is the top bar's title, so nothing floats over the messages. -->
      <Teleport v-if="phone" defer to="#topbar-center">
        <ChannelSwitcher bar :bot-name="bot.name" :groups="groups" :selected="group?.id ?? ''" @select="selectGroup" @create="creatingGroup = true" />
      </Teleport>
      <Teleport defer :to="phone ? '#topbar-actions' : '#chat-head-actions'">
        <Button
          id="chat-sidebar-toggle"
          variant="ghost"
          size="icon"
          class="rounded-full text-muted-foreground"
          :aria-label="panelOpen ? '收起右栏' : '展开右栏'"
          :aria-expanded="panelOpen"
          aria-controls="chat-sidebar"
          @click="setPanelOpen(!panelOpen)"
          ><PanelRight
        /></Button>
      </Teleport>
      <!-- The private chat stays mounted under a group, so a draft and its scroll position are there on the way back. -->
      <WebChat v-show="!group" :chat="chat" />
      <BotGroupView v-if="group" :key="group.id" :group="group" :bots="bots" @edit-bot="editBot" />
    </div>
    <ChatSidebar
      :group="sidebarGroup"
      @new-group="creatingGroup = true"
      :bot-name="bot.name"
      :status="chat.typing.value ? chat.activity.value || '正在回复…' : ''"
      :open="panelOpen"
      :desktop="desktop"
      :panel="shownPanel"
      :starting-session="startingSession"
      @update:open="setPanelOpen"
      @select="setPanel"
      @new-session="newSession"
      @edit="openFile('persona')"
      @manage-group="editingGroup = true"
    >
      <ChatSideContent
        :panel="shownPanel"
        :visible="panelOpen"
        :computers="computers"
        :devices-loading="devicesLoading"
        :devices-error="devicesError"
        :preferred-device-id="chat.state.snapshot?.computerDeviceId"
        :conversation="chat.state.snapshot?.conversation"
        :group="group"
        :groups="groups"
        :bots="bots"
        :busy="chat.typing.value"
        @back="setPanel('tasks')"
        @close="setPanelOpen(false)"
        @edit-bot="editBot"
        @manage-group="editingGroup = true"
      />
    </ChatSidebar>
    <!-- After the sidebar: on a phone that is a sheet, and these open over it. -->
    <CharacterEditor :open="editing === 'bot'" :bot="character" :file="file" @close="closeEditor" />
    <SubBotEditor
      :open="editing === 'sub'"
      :bot="subBot"
      :names="[]"
      :tools="agents.data?.tools ?? []"
      :models="agents.data?.models ?? []"
      :computers="computers"
      @close="closeEditor"
    />
    <BotGroupEditor
      :open="creatingGroup || editingGroup"
      :group="editingGroup ? group : undefined"
      :bots="agents.data?.items ?? []"
      :main="agents.data?.main ?? ''"
      @close="creatingGroup = editingGroup = false"
      @created="selectGroup"
      @removed="selectGroup('')"
    />
  </div>
</template>
<script setup lang="ts">
import { useMediaQuery } from "@vueuse/core";
import type { DeviceView } from "@yesimbot/contracts";
import { SidebarRight as PanelRight } from "reicon-vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";

import type { BotsSnapshot, BotView } from "../../../src/shared/agents";
import type { ChatSnapshot } from "../../../src/shared/chat";
import BotGroupEditor from "../components/BotGroupEditor.vue";
import BotGroupView from "../components/BotGroupView.vue";
import ChannelSwitcher from "../components/ChannelSwitcher.vue";
import CharacterEditor, { type CharacterFile } from "../components/CharacterEditor.vue";
import ChatSidebar, { type ChatPanel } from "../components/ChatSidebar.vue";
import ChatSideContent from "../components/ChatSideContent.vue";
import SubBotEditor from "../components/SubBotEditor.vue";
import { Button } from "../components/ui/button";
import WebChat from "../components/WebChat.vue";
import { api } from "../lib/api";
import { isWorkspaceDevice, loadDevices } from "../lib/devices";
import { confirmDialog } from "../lib/dialog";
import { editorRegistry } from "../lib/editor-guard";
import { terms } from "../lib/terms";
import { toast } from "../lib/toast";
import { useTopic } from "../lib/use-topic";
import { injectBotIdentity } from "../shell/bot-identity";
import { fullPage } from "../shell/page-width";
import { createWebChat } from "../state/web-chat";
const chat = createWebChat();
const topic = useTopic<ChatSnapshot>("chat");
watch(() => topic.data, chat.accept, { immediate: true });
const bot = injectBotIdentity();
const route = useRoute(),
  router = useRouter();
/**
 * What the page shows: the one private chat with the bot, or a group of bots to follow their work (user, 2026-12-02).
 * `?g=<id>` names the group; one that is gone leaves the private chat.
 */
const agents = useTopic<BotsSnapshot>("agents");
const groups = computed(() => agents.data?.groups ?? []);
const group = computed(() => groups.value.find((item) => item.id === route.query.g));
const bots = computed((): Record<string, BotView> => {
  const main = agents.data?.main ?? "";
  // A main bot without a character is none of the listed bots, and in every group all the same.
  return {
    [main]: { name: main, main: true, duty: "", persona: "", tools: [], lessons: "", updatedAt: 0 },
    ...Object.fromEntries((agents.data?.items ?? []).map((bot) => [bot.name, bot])),
  };
});
const sidebarGroup = computed(
  () =>
    group.value && {
      title: group.value.title,
      members: group.value.members.map((name) => ({ name, avatar: bots.value[name]?.avatar, engine: bots.value[name]?.engine })),
    },
);
/** Which bot's files are open: the main one's from the sidebar's avatar or a link (`?document=role|memory`), any from a group's message. */
const editing = ref<"bot" | "sub">(),
  editedName = ref(""),
  file = ref<CharacterFile>();
const character = computed(() => (agents.data?.items ?? []).find((item) => (editedName.value ? item.name === editedName.value && item.character : item.main)));
const subBot = computed(() => (bots.value[editedName.value]?.character ? undefined : bots.value[editedName.value]));
function openFile(name: CharacterFile) {
  editedName.value = "";
  file.value = name;
  editing.value = "bot";
}
function editBot(name: string) {
  const bot = bots.value[name];
  if (!bot) return;
  editedName.value = bot.main ? "" : name;
  file.value = undefined;
  editing.value = bot.character || bot.main ? "bot" : "sub";
}
function closeEditor() {
  editing.value = undefined;
  if (route.query.document) void router.replace({ query: { ...route.query, document: undefined }, hash: route.hash });
}
watch(
  () => route.query.document,
  (document) => {
    if (document === "role" || document === "memory") openFile(document === "role" ? "persona" : "memory");
  },
  { immediate: true },
);
const creatingGroup = ref(false),
  editingGroup = ref(false);
function selectGroup(id: string) {
  void router.replace({ query: { ...route.query, g: id || undefined }, hash: route.hash });
}
const desktop = useMediaQuery("(min-width: 1100px)");
/** The shell's phone layout (AppShell, max-width 900px), which has a top bar. */
const phone = useMediaQuery("(max-width: 900px)");
const panel = ref<ChatPanel>("tasks"),
  panelOpen = ref(desktop.value);
/** The tab of the private chat a group has not, and the other way round, shows the tasks. */
const shownPanel = computed((): ChatPanel => (panel.value === (group.value ? "schedules" : "bots") ? "tasks" : panel.value));
// Hiding the retained sidebar never discards a document or resets the selected panel.
function setPanel(value: ChatPanel) {
  panel.value = value;
  syncPanelRoute(true);
}
function setPanelOpen(open: boolean) {
  panelOpen.value = open;
  syncPanelRoute(open);
}
function syncPanelRoute(open: boolean) {
  void router.replace({
    query: {
      ...route.query,
      panel: open ? panel.value : undefined,
      view: undefined,
      document: undefined,
    },
    hash: route.hash,
  });
}
watch(panelOpen, async (open) => {
  if (!open) {
    await nextTick();
    document.getElementById("chat-sidebar-toggle")?.focus();
  }
});
watch(
  () => [route.query.panel, route.query.view],
  ([requested, legacyView]) => {
    const value = requested ?? (legacyView === "screen" ? "computer" : undefined);
    if (value === "schedules" || value === "bots" || value === "computer" || value === "tasks") {
      panel.value = value;
      panelOpen.value = true;
    }
  },
  { immediate: true },
);
const devices = ref<DeviceView[]>([]),
  devicesLoading = ref(true),
  devicesError = ref("");
const computers = computed(() => devices.value.filter((d) => !d.revokedAt && isWorkspaceDevice(d)));
let disposed = false,
  timer: ReturnType<typeof setTimeout> | undefined;
async function poll() {
  try {
    const result = await loadDevices(true);
    if (!disposed) {
      devices.value = result.devices;
      devicesError.value = "";
    }
  } catch {
    if (!disposed) devicesError.value = "暂时无法读取电脑状态，稍后会自动重试。";
  } finally {
    devicesLoading.value = false;
    if (!disposed) timer = setTimeout(poll, 15000);
  }
}
const startingSession = ref(false);
async function newSession() {
  if (startingSession.value) return;
  const c = chat.state.snapshot?.conversation;
  if (!c) return;
  startingSession.value = true;
  try {
    if (!(await editorRegistry.leave())) return;
    if (
      !(await confirmDialog({
        title: `开始新的${terms.chat}？`,
        message: "聊天记录会保留。新对话不带入旧聊天和摘要，未完成任务会取消。",
        confirmLabel: "开始新对话",
      }))
    )
      return;
    const result = await api<{ archived: boolean }>("/yesimbot/api/v1/conversations/archive", { channel: c.channel, session: c.session });
    if (result?.archived !== true) throw new Error("新对话未能确认，请重试。");
    await chat.load();
    toast("已开始新对话");
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e), "danger");
  } finally {
    startingSession.value = false;
  }
}
onMounted(() => {
  fullPage.value = true;
  void poll();
});
onBeforeUnmount(() => {
  disposed = true;
  clearTimeout(timer);
  chat.dispose();
  fullPage.value = false;
});
</script>
<style scoped>
.web-home {
  display: flex;
  height: 100%;
  min-height: 0;
  min-width: 0;
  /* Never scrollable itself, even by scrollIntoView (see AppShell's chat layout). */
  overflow: clip;
}
/* The owner's choice (2026-12-04): the bar is transparent and floats over the messages, which scroll on under it
   instead of being cut off by a band; the switcher in it stays faint until pointed at. */
.chat-main {
  --chat-head: 56px;
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
}
.chat-head {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 12px;
  min-width: 0;
  position: absolute;
  inset: 0 0 auto;
  z-index: 2;
  height: var(--chat-head);
  padding: 0 28px;
  pointer-events: none;
}
.chat-head > * {
  pointer-events: auto;
}
/* A phone has the shell's top bar: the switcher and the toggle sit there, and the messages start at the top. */
@media (max-width: 900px) {
  .chat-main {
    --chat-head: 0px;
  }
  .chat-head {
    display: none;
  }
}
</style>
