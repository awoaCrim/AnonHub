<template>
  <div ref="scroller" class="messages" role="log" aria-live="polite" aria-label="对话消息" @scroll="track">
    <slot name="top" />
    <div v-if="state.unavailable" class="empty-state">
      <h3>网页对话未开启</h3>
      <p>当前服务器版本不支持网页对话。</p>
    </div>
    <div v-else-if="!state.snapshot" class="loading" aria-busy="true">
      <Skeleton v-for="n in 3" :key="n" class="skeleton" :style="{ width: `${[56, 38, 64][n - 1]}%` }"></Skeleton>
    </div>
    <div v-else-if="!messages.length && !typing" class="empty-state">
      <h3>{{ empty }}</h3>
    </div>
    <ol v-else class="list">
      <template v-for="row in rows" :key="row.message.id">
        <li v-if="row.stamp" class="stamp">
          <time :datetime="new Date(row.message.at).toISOString()">{{ row.stamp }}</time>
        </li>
        <li
          class="message"
          :class="[row.message.role, row.message.status, { first: row.first, last: row.last, fresh: row.message.at > openedAt, member: row.message.sender }]"
        >
          <template v-if="row.message.sender && row.first">
            <button
              type="button"
              class="face"
              :aria-label="`打开${row.message.sender}`"
              :disabled="!bots?.[row.message.sender]"
              @click="emit('edit-bot', row.message.sender)"
            >
              <SubBotAvatar
                :name="row.message.sender"
                :avatar="bots?.[row.message.sender]?.avatar"
                :engine="bots?.[row.message.sender]?.engine"
                :look="bots?.[row.message.sender]?.look"
                style="--avatar-size: 32px"
              />
            </button>
            <strong class="sender"
              >{{ row.message.sender }}<template v-if="row.message.to"> 私聊 {{ row.message.to }}</template></strong
            >
          </template>
          <div v-if="row.message.text" class="bubble">
            <FoldText v-if="fold">
              <ChatMarkdown v-if="row.message.role === 'bot'" :text="row.message.text" />
              <p v-else class="text">{{ row.message.text }}</p>
            </FoldText>
            <template v-else>
              <ChatMarkdown v-if="row.message.role === 'bot'" :text="row.message.text" />
              <p v-else class="text">{{ row.message.text }}</p>
            </template>
          </div>
          <ChatAttachments
            v-if="row.attachments.length"
            class="attachments"
            :attachments="row.attachments"
            @open="emit('open', $event)"
            @loaded="scrollToEnd()"
          />
          <span v-if="row.message.reaction" class="reaction" role="img" :aria-label="`${botName}回应了 ${row.message.reaction}`">{{
            row.message.reaction
          }}</span>
          <div v-if="row.message.choices?.length && row.message === messages.at(-1)" class="choices" role="group" aria-label="可以直接点选回复">
            <Button
              v-for="choice in row.message.choices"
              :key="choice"
              variant="outline"
              size="sm"
              class="rounded-full"
              @click="choose(row.message.sender ? `@${row.message.sender} ${choice}` : choice)"
              >{{ choice }}</Button
            >
          </div>
          <small v-if="statusText(row.message)" class="meta"
            >{{ statusText(row.message)
            }}<button
              v-if="chat.failure(row.message.id) !== undefined"
              type="button"
              class="retry"
              :title="chat.failure(row.message.id)"
              @click="chat.retry(row.message.id)"
            >
              重试
            </button></small
          >
        </li>
      </template>
      <li v-if="turnFailure && !typing" class="message bot failed">
        <small class="meta" role="status">没有回复：{{ turnFailure }}</small>
      </li>
      <li v-if="typing" class="message bot typing first last" :class="{ member: state.snapshot?.replying }">
        <span v-if="state.snapshot?.replying" class="faces" aria-hidden="true"
          ><SubBotAvatar
            v-for="name in state.snapshot.replying.slice(0, 5)"
            :key="name"
            :name="name"
            :avatar="bots?.[name]?.avatar"
            :engine="bots?.[name]?.engine"
            :look="bots?.[name]?.look"
            style="--avatar-size: 32px"
        /></span>
        <div class="bubble">
          <span class="dots" aria-hidden="true"><i></i><i></i><i></i></span
          ><span v-if="activity" class="ml-3 text-sm text-muted-foreground" role="status">{{ activity }}</span
          ><span v-else class="sr-only">{{ state.snapshot?.replying?.join("、") }}正在输入</span>
        </div>
      </li>
    </ol>
  </div>

  <!-- Between the messages and the composer, so it stays above that however tall it grows. -->
  <div v-if="!atBottom && messages.length" class="jump-line">
    <Button variant="outline" size="sm" class="jump" type="button" @click="scrollToEnd(true)"><ArrowDown />回到最新</Button>
  </div>
</template>
<script setup lang="ts">
import { ArrowDown } from "reicon-vue";
import { computed, nextTick, onMounted, ref, watch } from "vue";

import type { BotView } from "../../../src/shared/agents";
import type { ChatAttachment, ChatMessage } from "../../../src/shared/chat";
import { formatTime } from "../lib/format";
import { toastErrors } from "../lib/toast";
import type { createWebChat } from "../state/web-chat";
import ChatAttachments from "./ChatAttachments.vue";
import ChatMarkdown from "./ChatMarkdown.vue";
import FoldText from "./FoldText.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import { Button } from "./ui/button";
import { Skeleton } from "./ui/skeleton";

/**
 * What was said in a conversation, the private chat or a group of bots (`bots`: its members by name). It stands in a
 * `.web-chat`. `fold`: long messages show their start until opened.
 */
const props = defineProps<{
  chat: ReturnType<typeof createWebChat>;
  empty: string;
  botName?: string;
  bots?: Record<string, BotView | undefined>;
  fold?: boolean;
}>();
const emit = defineEmits<{ open: [attachment: ChatAttachment]; "edit-bot": [name: string] }>();
const { state, messages, typing, activity, turnFailure } = props.chat;
toastErrors(
  () => state.loadError,
  () => (state.loadError = ""),
  undefined,
  () => () => void props.chat.load(),
);

/** A clickable option is sent as the user's reply, as if typed. */
function choose(choice: string) {
  scrollToEnd(true);
  void props.chat.send(choice);
}
const OUTCOME: Record<string, string> = { failed: "没有完成", cancelled: "已取消", unknown: "结果未确认" };
/** The list is in the message already, so its address carries it; a cut emoji's half cannot be in an address. */
const listFile = ({ name, text }: { name: string; text: string }): ChatAttachment => ({
  kind: "file",
  name,
  url: `data:text/plain;charset=utf-8,${encodeURIComponent(text.replace(/\p{Cs}/gu, "\ufffd"))}`,
});
const statusText = (message: ChatMessage) =>
  message.role !== "user" ? (OUTCOME[message.outcome ?? ""] ?? "") : message.status === "sending" ? "发送中…" : message.status === "failed" ? "没有发出去" : "";
/** Day separators carry the date, so each group shows only its clock time. */
function time(value: number) {
  const text = formatTime(value);
  return /^\d\d-\d\d \d\d:\d\d$/.test(text) ? text.slice(6) : text;
}

/** Consecutive messages from one side (in a group: from one member) within five minutes form a group, set closer together. */
const GROUP_GAP = 5 * 60_000;
/** A centred time between messages: at the start of each day and after a quarter of an hour of quiet. */
const STAMP_GAP = 15 * 60_000;
const rows = computed(() => {
  const list = messages.value;
  return list.map((message, index) => {
    const previous = list[index - 1],
      next = list[index + 1];
    const joined = (a?: ChatMessage, b?: ChatMessage) =>
      !!a && !!b && a.role === b.role && a.sender === b.sender && a.to === b.to && b.at - a.at < GROUP_GAP && dayKey(a.at) === dayKey(b.at);
    return {
      message,
      attachments: [...(message.attachments ?? []), ...(message.lists ?? []).map(listFile)],
      first: !joined(previous, message),
      last: !joined(message, next),
      stamp:
        !previous || dayKey(previous.at) !== dayKey(message.at)
          ? `${dayLabel(message.at)} ${time(message.at)}`.trim()
          : message.at - previous.at >= STAMP_GAP
            ? time(message.at)
            : "",
    };
  });
});
const dayKey = (value: number) => formatTime(value, "day");
function dayLabel(value: number) {
  const today = new Date(),
    date = new Date(value);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (dayKey(value) === dayKey(today.getTime())) return "今天";
  if (dayKey(value) === dayKey(yesterday.getTime())) return "昨天";
  if (!Number.isFinite(date.getTime())) return "";
  const day = `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  return date.getFullYear() === today.getFullYear() ? day : `${date.getFullYear()} 年 ${day}`;
}

// Follow new messages while the reader is at the bottom; scrolling up to read stops that.
const scroller = ref<HTMLElement>();
const atBottom = ref(true);
let stick = true;
function track() {
  const element = scroller.value;
  if (!element) return;
  atBottom.value = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
  stick = atBottom.value;
}

function scrollToEnd(force = false) {
  void nextTick(() => {
    const element = scroller.value;
    if (!element || !(force || stick)) return;
    element.scrollTop = element.scrollHeight;
    atBottom.value = stick = true;
  });
}
watch(
  () => [messages.value.length, messages.value.at(-1)?.id, typing.value, turnFailure.value] as const,
  () => scrollToEnd(),
);

onMounted(() => scrollToEnd(true));
// Opening another conversation starts at its newest message; only what arrives after that rises into place.
const openedAt = ref(Date.now());
watch(
  () => state.snapshot?.conversation.id,
  () => {
    openedAt.value = Date.now();
    scrollToEnd(true);
  },
);
defineExpose({ scrollToEnd });
</script>
<style scoped>
@reference "../styles/app.css";

/* A column, so the empty state fills what the caller's top slot leaves. */
.messages {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: calc(16px + var(--chat-head, 0px)) var(--gutter) 20px;
  scroll-padding-block: calc(24px + var(--chat-head, 0px)) 24px;
}
/* A quick load never flashes the placeholder: it fades in only after a quarter second. */
.loading {
  display: grid;
  gap: 16px;
  opacity: 0;
  animation: show-late 0.2s ease 0.25s forwards;
}
@keyframes show-late {
  to {
    opacity: 1;
  }
}
.message.fresh {
  animation: rise 0.2s cubic-bezier(0.2, 0, 0, 1);
}
@keyframes rise {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
}
.loading .skeleton {
  border-radius: 20px;
  height: 42px;
}
.loading .skeleton:nth-child(2) {
  justify-self: end;
}
/* Nothing in the column gives way to the others: a heading in the top slot keeps its height above a long list. */
.messages > * {
  flex-shrink: 0;
}
.messages > .empty-state {
  display: grid;
  flex: 1;
  place-content: center;
  max-width: 420px;
  margin: 0 auto;
  text-align: center;
}

.list {
  display: grid;
  margin: 0;
  padding: 0;
  list-style: none;
}
/* The time between messages: quiet, centred, nothing drawn around it. */
.stamp {
  @apply text-xs text-muted-foreground;
  justify-self: center;
  margin: 28px 0 12px;
  font-variant-numeric: tabular-nums;
}
.list > .stamp:first-child {
  margin-top: 4px;
}
/* One message per row; a group of one side's messages sits closer together. */
.message {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  row-gap: 4px;
  align-items: end;
  margin-top: 4px;
}
.message.first {
  margin-top: 16px;
}
.stamp + .message,
.list > .message:first-child {
  margin-top: 0;
}
.message.user {
  grid-template-columns: minmax(0, max-content);
  justify-content: end;
  justify-items: end;
}
/* Filled grey bubbles, no border or shadow: the side tells the two apart. */
.bubble {
  @apply text-foreground;
  min-width: 0;
  max-width: min(640px, 88%);
  padding: 12px 16px;
  border-radius: 20px;
  background: var(--bubble-bot);
  font-size: 16px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.message.bot .bubble {
  justify-self: start;
}
/* A table gets the whole column before it has to scroll. */
.message.bot .bubble:has(.table-scroll) {
  max-width: 100%;
}
.message.user .bubble {
  max-width: 100%;
  background: var(--bubble-user);
}
.message.user {
  max-width: min(640px, 88%);
  justify-self: end;
}
.message.user.sending .bubble {
  opacity: 0.6;
}
.message.user.failed .bubble {
  @apply bg-danger-soft text-destructive;
}
.text {
  margin: 0;
  white-space: pre-wrap;
}
/* Images and files stand on their own beside the words, never inside a bubble: above the user's words, below the bot's. */
.attachments {
  max-width: min(640px, 88%);
}
.message.user .attachments {
  order: -1;
  max-width: 100%;
}
.message.user .attachments :deep(.images),
.message.user .attachments :deep(.files) {
  justify-content: end;
}
.message.user.sending .attachments {
  opacity: 0.6;
}
.retry {
  margin-left: 0.5rem;
  text-decoration: underline;
  cursor: pointer;
}
.meta {
  @apply text-xs text-muted-foreground;
  grid-column: -2;
  padding: 0 8px;
}
.message.failed .meta {
  @apply text-destructive;
}
/* Its emoji on the user's message, tucked under the bubble's corner. */
.reaction {
  grid-column: -2;
  justify-self: end;
  margin-top: -16px;
  margin-right: 12px;
  padding: 0 8px;
  border: 2px solid var(--bg);
  border-radius: 999px;
  background: var(--surface);
  box-shadow: 0 1px 2px rgb(0 0 0 / 8%);
  font-size: 14px;
  line-height: 1.6;
}
.choices {
  grid-column: -2;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 4px;
}
.typing .bubble {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
}
.dots {
  display: inline-flex;
  gap: 4px;
  padding: 4px 4px;
}
.dots i {
  @apply rounded-full bg-muted-foreground;
  width: 6px;
  height: 6px;
  animation: blink 1.2s infinite ease-in-out;
}
.dots i:nth-child(2) {
  animation-delay: 0.2s;
}
.dots i:nth-child(3) {
  animation-delay: 0.4s;
}
@keyframes blink {
  0%,
  80%,
  100% {
    opacity: 0.25;
  }
  40% {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .dots i {
    animation: none;
    opacity: 0.6;
  }
}
/* Floats over the messages like the composer: white with its line and shadow, so it reads over a grey bubble too. */
.jump-line {
  position: relative;
  z-index: 1;
  height: 0;
}
.jump {
  @apply bg-card hover:bg-muted;
  border: 1px solid var(--composer-border);
  border-radius: 16px;
  box-shadow: var(--composer-shadow);
  position: absolute;
  left: 50%;
  bottom: 12px;
  transform: translateX(-50%);
}

/* In a group: who spoke, once for what they said in a row. */
.message.member {
  position: relative;
  padding-left: 44px;
}
.face {
  position: absolute;
  top: 0;
  left: 0;
  border-radius: 999px;
}
.sender {
  @apply text-xs font-medium text-muted-foreground;
  padding-left: 4px;
}
.message.typing.member {
  grid-template-columns: max-content minmax(0, 1fr);
  column-gap: 12px;
  padding-left: 0;
}
.faces {
  display: flex;
  gap: 4px;
}
/* A phone: the bot's words may take the whole column (they are most of what is read), the user's stay to the right;
   bubbles a little tighter so a line holds more. */
@media (max-width: 640px) {
  .messages {
    padding: 16px 16px 20px;
  }
  .message.first {
    margin-top: 12px;
  }
  .bubble {
    max-width: 100%;
    padding: 10px 14px;
    border-radius: 18px;
    line-height: 1.6;
  }
  .message.user,
  .attachments {
    max-width: 85%;
  }
  .message.bot .attachments {
    max-width: 100%;
  }
}
</style>
