<template>
  <section class="group-view" :aria-label="group.title">
    <div ref="scroller" class="group-scroll" role="log" aria-label="群消息">
      <Alert v-if="failed" variant="warn" as="p">暂时无法读取群消息，稍后会自动重试。</Alert>
      <LoadingRows v-else-if="!messages" :count="3" label="正在读取群消息" />
      <div v-else-if="!messages.length" class="grid min-h-64 place-items-center text-sm text-muted-foreground">暂无消息</div>
      <ol v-else class="grid gap-6">
        <li v-for="(message, index) in messages" :key="index" class="flex items-start gap-3">
          <BotAvatar v-if="message.from === 'main'" class="shrink-0 rounded-full" style="--avatar-size: 32px" />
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
              <strong class="shrink-0 text-[13px] font-semibold">{{ message.from === "main" ? botName : message.agent }}</strong>
              <span v-if="message.from === 'agent' && bots[message.agent]" class="truncate text-xs text-muted-foreground">{{ bots[message.agent]!.duty }}</span>
              <time class="shrink-0 text-xs text-muted-foreground" :datetime="new Date(message.at).toISOString()">{{ formatTime(message.at) }}</time>
              <span v-if="message.from === 'agent' && message.status && message.status !== 'succeeded'" class="shrink-0 text-xs text-muted-foreground">{{
                STATUS[message.status] ?? message.status
              }}</span>
            </p>
            <p class="group-text">
              <span v-if="message.from === 'main'" class="mr-1 font-medium">@{{ message.agent }}</span
              >{{ message.text }}
            </p>
          </div>
        </li>
      </ol>
    </div>
  </section>
</template>
<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from "vue";

import type { BotGroup, BotGroupMessage, BotGroupMessages, BotView } from "../../../src/shared/agents";
import { api } from "../lib/api";
import { formatTime } from "../lib/format";
import BotAvatar from "../shell/BotAvatar.vue";
import LoadingRows from "./LoadingRows.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import { Alert } from "./ui/alert";

/**
 * A group of 子 bot, read only (user, 2026-12-02): what the main bot handed its members and what they reported, in
 * order. Nobody speaks here; `revision` changes whenever the bots' work did, and the messages are read again.
 */
const props = defineProps<{ group: BotGroup; botName: string; bots: Record<string, BotView | undefined>; revision: unknown }>();
const emit = defineEmits<{ "edit-bot": [name: string] }>();
const STATUS: Record<string, string> = { failed: "没有完成", waiting: "等你处理", cancelled: "已取消", unknown: "结果未确认" };
const messages = ref<BotGroupMessage[]>();
const failed = ref(false);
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
    void load();
  },
  { immediate: true },
);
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
.group-text {
  margin-top: 2px;
  color: var(--text);
  font-size: 15px;
  line-height: 1.75;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
</style>
