<template>
  <section class="group-view" :aria-label="group.title">
    <div ref="scroller" class="group-scroll" role="log" aria-label="群消息">
      <Alert v-if="failed" variant="warn" as="p">暂时无法读取群消息，稍后会自动重试。</Alert>
      <LoadingRows v-else-if="!messages" :count="3" label="正在读取群消息" />
      <div v-else-if="!messages.length" class="grid min-h-64 place-items-center text-sm text-muted-foreground">暂无消息</div>
      <ol v-else class="grid grid-cols-1 gap-6">
        <li v-for="(message, index) in messages" :key="index" class="flex items-start gap-3">
          <span v-if="message.from === 'owner'" class="owner-mark" aria-hidden="true"><UserRound class="size-[18px]" /></span>
          <button
            v-else
            type="button"
            class="shrink-0 rounded-full"
            :aria-label="`打开${message.agent}`"
            :disabled="!bots[message.agent]"
            @click="emit('edit-bot', message.agent)"
          >
            <SubBotAvatar :name="message.agent" :avatar="bots[message.agent]?.avatar" style="--avatar-size: 32px" />
          </button>
          <div class="min-w-0 flex-1">
            <p class="flex items-baseline gap-2">
              <strong class="shrink-0 text-[13px] font-semibold">{{ message.from === "owner" ? "我" : message.agent }}</strong>
              <span v-if="message.from === 'agent' && bots[message.agent]" class="truncate text-xs text-muted-foreground">{{ bots[message.agent]!.duty }}</span>
              <time class="shrink-0 text-xs text-muted-foreground" :datetime="new Date(message.at).toISOString()">{{ formatTime(message.at) }}</time>
              <span v-if="message.from === 'agent' && message.status && message.status !== 'succeeded'" class="shrink-0 text-xs text-muted-foreground">{{
                STATUS[message.status] ?? message.status
              }}</span>
            </p>
            <!-- What a bot wrote is Markdown, as in the private chat; the account holder's words show as typed. -->
            <p v-if="message.from === 'owner'" class="group-text">
              <span class="mr-1 font-medium">@{{ message.agent }}</span
              >{{ message.text }}
            </p>
            <div v-else class="group-text"><ChatMarkdown :text="message.text" /></div>
            <ChatAttachments v-if="message.lists" class="mt-2" :attachments="message.lists.map(listFile)" @open="viewing = $event" />
          </div>
        </li>
      </ol>
    </div>
    <form class="composer" aria-label="在群里说话" @submit.prevent="send">
      <ul v-if="choices.length" class="mentions" role="listbox" aria-label="群成员">
        <li v-for="(name, index) in choices" :key="name" role="option" :aria-selected="index === picked">
          <button type="button" class="mention" :class="{ picked: index === picked }" @mousedown.prevent="mention(name)">
            <SubBotAvatar :name="name" :avatar="bots[name]?.avatar" style="--avatar-size: 24px" /><span class="truncate">{{ name }}</span>
          </button>
        </li>
      </ul>
      <div class="field">
        <label class="sr-only" for="group-input">消息</label>
        <Textarea
          id="group-input"
          ref="input"
          v-model="draft"
          class="min-h-0 border-0 bg-transparent shadow-none focus-visible:ring-0 dark:bg-transparent"
          :rows="rows"
          maxlength="4000"
          placeholder="@"
          :disabled="!members.length"
          @keydown="keydown"
          @input="track"
          @click="track"
          @blur="at = -1"
        ></Textarea>
        <Button variant="default" class="send" type="submit" :disabled="sending || !draft.trim() || !members.length" aria-label="发送">
          <ArrowUp class="size-4" />
        </Button>
      </div>
      <p v-if="error" class="composer-error" role="alert">{{ error }}</p>
    </form>
    <AttachmentViewer :attachment="viewing" @close="viewing = undefined" />
  </section>
</template>
<script setup lang="ts">
import { ArrowUp, User as UserRound } from "reicon-vue";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";

import type { BotGroup, BotGroupMessage, BotGroupMessages, BotGroupSay, BotView } from "../../../src/shared/agents";
import type { ChatAttachment } from "../../../src/shared/chat";
import { api, ApiError } from "../lib/api";
import { formatTime } from "../lib/format";
import AttachmentViewer from "./AttachmentViewer.vue";
import ChatAttachments from "./ChatAttachments.vue";
import ChatMarkdown from "./ChatMarkdown.vue";
import LoadingRows from "./LoadingRows.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import { Alert } from "./ui/alert";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

/**
 * A group of bots: what the account holder handed its members here by naming them with `@`, and what they reported, in
 * order. Work the main bot hands a member is between those two and is not here. `revision` changes whenever the bots'
 * work did, and the messages are read again.
 */
const props = defineProps<{ group: BotGroup; bots: Record<string, BotView | undefined>; revision: unknown }>();
const emit = defineEmits<{ "edit-bot": [name: string] }>();
const STATUS: Record<string, string> = { failed: "没有完成", waiting: "等你处理", cancelled: "已取消", unknown: "结果未确认" };
const draft = ref(""),
  sending = ref(false),
  error = ref(""),
  input = ref<{ $el: HTMLTextAreaElement }>(),
  // Where the `@` being typed is, and which member of the list is picked; -1: no list.
  at = ref(-1),
  picked = ref(0);
const messages = ref<BotGroupMessage[]>();
const failed = ref(false);
const viewing = ref<ChatAttachment>();
/** The list is in the message already, so its address carries it; a cut emoji's half cannot be in an address. */
const listFile = ({ name, text }: { name: string; text: string }): ChatAttachment => ({
  kind: "file",
  name,
  url: `data:text/plain;charset=utf-8,${encodeURIComponent(text.replace(/\p{Cs}/gu, "\ufffd"))}`,
});
const scroller = ref<HTMLElement>();
let disposed = false,
  reading = 0;
onBeforeUnmount(() => {
  disposed = true;
});

async function load() {
  const turn = ++reading;
  const id = props.group.id;
  try {
    const result = await api<BotGroupMessages>(`/yesimbot/api/v1/agents/groups/messages?id=${encodeURIComponent(id)}`, undefined, { fresh: true });
    if (disposed || turn !== reading) return;
    const grew = result.messages.length !== messages.value?.length;
    messages.value = result.messages;
    failed.value = false;
    if (grew) {
      await nextTick();
      scroller.value?.scrollTo({ top: scroller.value.scrollHeight });
    }
  } catch {
    if (!disposed && turn === reading) failed.value = !messages.value;
  }
}
watch(
  () => props.group.id,
  () => {
    messages.value = undefined;
    draft.value = "";
    error.value = "";
    void load();
  },
  { immediate: true },
);

// ---------- Speaking ----------
/** The members there still are. */
const members = computed(() => props.group.members.filter((name) => props.bots[name]));
const rows = computed(() => Math.min(6, draft.value.split("\n").length));
const choices = computed(() => {
  if (at.value < 0) return [];
  const typed = draft.value.slice(at.value + 1, input.value?.$el.selectionStart ?? draft.value.length).toLowerCase();
  return members.value.filter((name) => name.toLowerCase().includes(typed));
});
/** Opens the member list while the caret is in a word that starts with `@`. */
function track() {
  const caret = input.value?.$el.selectionStart ?? draft.value.length;
  const start = draft.value.lastIndexOf("@", caret - 1);
  at.value = start >= 0 && !/\s/.test(draft.value.slice(start, caret)) ? start : -1;
  picked.value = 0;
}
function mention(name: string) {
  const caret = input.value?.$el.selectionStart ?? draft.value.length;
  const head = `${draft.value.slice(0, at.value)}@${name} `;
  draft.value = head + draft.value.slice(caret);
  at.value = -1;
  void nextTick(() => {
    input.value?.$el.focus();
    input.value?.$el.setSelectionRange(head.length, head.length);
  });
}
function keydown(event: KeyboardEvent) {
  if (event.isComposing) return;
  if (choices.value.length) {
    const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (move) {
      event.preventDefault();
      picked.value = (picked.value + move + choices.value.length) % choices.value.length;
      return;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      mention(choices.value[picked.value]!);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      at.value = -1;
      return;
    }
  }
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    void send();
  }
}
async function send() {
  const text = draft.value.trim();
  if (!text || sending.value) return;
  sending.value = true;
  error.value = "";
  try {
    await api("/yesimbot/api/v1/agents/groups/messages", { id: props.group.id, text } satisfies BotGroupSay);
    if (disposed) return;
    draft.value = "";
    await load();
  } catch (cause) {
    if (disposed) return;
    const code = cause instanceof ApiError ? cause.code : "";
    error.value = code === "mention_required" ? "用 @ 指明交给谁。" : code === "text_required" ? "写上要它做什么。" : "没有发出去，请稍后再试。";
  } finally {
    sending.value = false;
  }
}
watch(
  () => [props.revision, props.group.members.join("\n")],
  () => void load(),
);
</script>
<style scoped>
.group-view {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
}
/* The same column as the private chat (WebChat's `.messages`), so the title does not move when switching. */
.group-scroll {
  --gutter: max(24px, calc((100% - 680px) / 2));
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 16px var(--gutter) 48px;
}
@media (min-width: 901px) {
  .group-scroll {
    --gutter: max(40px, calc((100% - 680px) / 2));
  }
}
@media (max-width: 640px) {
  .group-scroll {
    padding: 12px 16px 32px;
  }
}
.owner-mark {
  display: grid;
  flex: none;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: var(--group);
  color: var(--text-2);
}
/* The same pill as the private chat's composer (WebChat). */
.composer {
  --gutter: max(24px, calc((100% - 680px) / 2));
  position: relative;
  flex-shrink: 0;
  margin: 0 var(--gutter) max(20px, env(safe-area-inset-bottom));
  padding: 4px;
  border: 1px solid var(--composer-border);
  border-radius: 26px;
  background: var(--card);
  box-shadow: var(--composer-shadow);
  transition: border-color 0.15s;
}
.composer:focus-within {
  border-color: var(--line-strong);
}
@media (min-width: 901px) {
  .composer {
    --gutter: max(40px, calc((100% - 680px) / 2));
  }
}
@media (max-width: 640px) {
  .composer {
    margin: 0 12px max(12px, env(safe-area-inset-bottom));
  }
}
.field {
  display: flex;
  align-items: flex-end;
  gap: 4px;
  padding-left: 12px;
}
.field :deep(textarea) {
  flex: 1;
  min-width: 0;
  padding: 8px 0;
  resize: none;
  font-size: 16px;
  line-height: 24px;
}
.send {
  flex: none;
  width: 40px;
  height: 40px;
  padding: 0;
  border-radius: 50%;
}
.mentions {
  position: absolute;
  right: 0;
  bottom: calc(100% + 8px);
  left: 0;
  display: grid;
  gap: 4px;
  max-height: 240px;
  padding: 8px;
  overflow-y: auto;
  border: 1px solid var(--composer-border);
  border-radius: 16px;
  background: var(--card);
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
.composer-error {
  padding: 4px 16px 8px;
  color: var(--destructive);
  font-size: 14px;
}
.group-text {
  margin-top: 2px;
  color: var(--text);
  font-size: 15px;
  line-height: 1.75;
  overflow-wrap: anywhere;
}
p.group-text {
  white-space: pre-wrap;
}
</style>
