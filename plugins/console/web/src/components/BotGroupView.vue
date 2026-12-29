<template>
  <ChatPane :aria-label="group.title">
    <ChatMessages
      ref="list"
      :chat="chat"
      empty="暂无消息"
      :bots="bots"
      :fold="group.foldLong !== false"
      @open="viewing = $event"
      @edit-bot="emit('edit-bot', $event)"
    />
    <ChatComposer
      ref="composer"
      v-model="draft"
      input-id="group-input"
      label="在群里说话"
      :placeholder="`发送消息到${group.title}`"
      :disabled="!members.length"
      :ready="!!draft.trim() && !!state.snapshot"
      :error="state.error"
      @submit="submit"
      @keydown.capture="keydown"
      @input="track"
      @click="track"
      @focusout="caret = -1"
    >
      <template #above>
        <ul v-if="choices.length" class="mentions" role="listbox" aria-label="群成员">
          <li v-for="(name, index) in choices" :key="name" role="option" :aria-selected="index === picked">
            <button type="button" class="mention" :class="{ picked: index === picked }" @mousedown.prevent @click.stop="mention(name)">
              <SubBotAvatar
                :name="name"
                :avatar="bots[name]?.avatar"
                :engine="bots[name]?.engine"
                :title="bots[name]?.title"
                style="--avatar-size: 24px"
              /><span class="truncate">{{ name }}</span>
            </button>
          </li>
        </ul>
      </template>
    </ChatComposer>
    <AttachmentViewer :attachment="viewing" @close="viewing = undefined" />
  </ChatPane>
</template>
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";

import type { BotGroup, BotGroupsActivity, BotView } from "../../../src/shared/agents";
import type { ChatAttachment } from "../../../src/shared/chat";
import { api } from "../lib/api";
import { useTopic } from "../lib/use-topic";
import { createWebChat } from "../state/web-chat";
import AttachmentViewer from "./AttachmentViewer.vue";
import ChatComposer from "./ChatComposer.vue";
import ChatMessages from "./ChatMessages.vue";
import ChatPane from "./ChatPane.vue";
import SubBotAvatar from "./SubBotAvatar.vue";

/**
 * A group of bots, as the private chat shows its conversation. A word names its readers with `@`; the account holder's
 * without a name is for the main bot. Work the main bot hands a member is between those two and is not here. The
 * component lives as long as its group is open (`key`).
 */
const props = defineProps<{ group: BotGroup; bots: Record<string, BotView | undefined> }>();
const emit = defineEmits<{ "edit-bot": [name: string] }>();
const GROUP_MESSAGES = "/yesimbot/api/v1/agents/groups/messages";
const chat = createWebChat(api, { paths: { read: `${GROUP_MESSAGES}?id=${encodeURIComponent(props.group.id)}`, send: GROUP_MESSAGES } });
const { state } = chat;
onBeforeUnmount(chat.dispose);
// The topic tells that something was said or who answers; the messages themselves are read here.
const topic = useTopic<BotGroupsActivity>("groups");
watch(
  () => topic.data,
  () => void chat.load(),
  { immediate: true },
);

const list = ref<InstanceType<typeof ChatMessages>>(),
  composer = ref<InstanceType<typeof ChatComposer>>(),
  viewing = ref<ChatAttachment>();
const draft = ref(""),
  // Where the caret is, and which member of the list is picked; -1: no list.
  caret = ref(-1),
  picked = ref(0);
/** The members there still are. */
const members = computed(() => props.group.members.filter((name) => props.bots[name]));
/** Where the `@` of the word the caret is in stands; -1: in none. */
const at = computed(() => {
  const before = draft.value.slice(0, Math.max(0, caret.value));
  const start = before.lastIndexOf("@");
  return /\s/.test(before.slice(start)) ? -1 : start;
});
const choices = computed(() => {
  if (at.value < 0) return [];
  const typed = draft.value.slice(at.value + 1, caret.value).toLowerCase();
  return [...(members.value.length > 1 ? ["全体成员"] : []), ...members.value].filter((name) => name.toLowerCase().includes(typed));
});
function track() {
  caret.value = composer.value?.field()?.selectionStart ?? draft.value.length;
  picked.value = 0;
}
function mention(name: string) {
  const head = `${draft.value.slice(0, at.value)}@${name} `;
  draft.value = head + draft.value.slice(caret.value);
  caret.value = -1;
  void nextTick(() => {
    const field = composer.value?.field();
    field?.focus();
    field?.setSelectionRange(head.length, head.length);
  });
}
/** Keys for the open list are taken before the text field sees them. */
function keydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || !choices.value.length) return;
  const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];
  if (move) picked.value = (picked.value + move + choices.value.length) % choices.value.length;
  else if (event.key === "Enter" || event.key === "Tab") mention(choices.value[picked.value]!);
  else if (event.key === "Escape") caret.value = -1;
  else return;
  event.preventDefault();
  event.stopPropagation();
}
function submit() {
  const text = draft.value.trim();
  if (!text || !state.snapshot) return;
  draft.value = "";
  caret.value = -1;
  list.value?.scrollToEnd(true);
  void chat.send(text);
}
</script>
<style scoped>
@reference "../styles/app.css";

.mentions {
  @apply bg-card;
  position: absolute;
  right: 0;
  bottom: calc(100% + 8px);
  left: 0;
  z-index: 2;
  display: grid;
  gap: 4px;
  max-height: 240px;
  padding: 8px;
  overflow-y: auto;
  border: 1px solid var(--composer-border);
  border-radius: 16px;
  box-shadow: var(--composer-shadow);
}
.mention {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-width: 0;
  padding: 8px 12px;
  border-radius: 12px;
  font-size: 14px;
  text-align: left;
}
.mention:hover,
.mention.picked {
  background: var(--group);
}
</style>
