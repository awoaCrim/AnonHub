<template>
  <Dialog :open="!!bot" @update:open="(open) => !open && !sending && emit('close')">
    <DialogContent v-if="bot" class="gap-6 sm:max-w-lg" :aria-describedby="undefined">
      <DialogHeader>
        <DialogTitle class="flex min-w-0 items-center gap-3">
          <SubBotAvatar :name="bot.name" :look="bot.look" :avatar="bot.avatar" :engine="bot.engine" style="--avatar-size: 32px" />
          <span class="truncate">派活给{{ bot.title || bot.name }}</span>
        </DialogTitle>
      </DialogHeader>
      <form :id="formId" class="grid gap-4" @submit.prevent="send">
        <Textarea v-model="text" class="min-h-32 rounded-xl" maxlength="16000" aria-label="要做的事" autofocus />
        <PickerMenu v-if="sessions.length" v-model="session" field label="会话" :options="options" />
      </form>
      <DialogFooter>
        <Button variant="outline" type="button" :disabled="sending" @click="emit('close')">取消</Button>
        <Button type="submit" :form="formId" :disabled="sending || !text.trim()">派活</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";

import type { BotAssignRequest, BotView } from "../../../src/shared/agents";
import { api, ApiError } from "../lib/api";
import type { PickerOption } from "../lib/picker";
import { toast } from "../lib/toast";
import { newClientId } from "../state/web-chat";
import PickerMenu from "./PickerMenu.vue";
import SubBotAvatar from "./SubBotAvatar.vue";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Textarea } from "./ui/textarea";

/** Hands a bot work without a word to the main bot, which still checks what comes back and tells it in the private chat. */
const props = defineProps<{ bot?: BotView }>();
const emit = defineEmits<{ close: []; sent: [] }>();
const ERRORS: Record<string, string> = {
  task_agent_unknown: "这个 Bot 已经不在了。",
  task_session_unknown: "这个会话已经不在了，请重新选择。",
  task_model_not_allowed: "它的模型已不可用，请在设置中重新选择。",
  task_model_unavailable: "它的模型当前不可用，请检查模型设置。",
  task_queue_full: "排队的任务太多了，请稍后再试。",
};
const formId = useId();
const text = ref(""),
  session = ref(""),
  sending = ref(false);
/** What was last sent, and the ID it went by: the same work sent again after a lost answer is not handed over twice. */
let sent = "",
  clientId = "";
watch(
  () => props.bot?.name,
  () => {
    text.value = "";
    session.value = "";
    sent = "";
  },
  { immediate: true },
);
const sessions = computed(() => (props.bot?.sessions ?? []).filter((item) => !item.archived));
const options = computed((): PickerOption[] => [
  { value: "", label: "新会话" },
  ...sessions.value.map(({ id, title, busy }, index) => ({ value: id, label: title, divider: !index, ...(busy ? { note: "进行中" } : {}) })),
]);
async function send() {
  const { bot } = props;
  if (!bot || sending.value || !text.value.trim()) return;
  const work = { name: bot.name, text: text.value.trim(), ...(session.value ? { session: session.value } : {}) };
  if (JSON.stringify(work) !== sent) {
    sent = JSON.stringify(work);
    clientId = newClientId();
  }
  sending.value = true;
  try {
    await api("/yesimbot/api/v1/agents/tasks", { ...work, clientId } satisfies BotAssignRequest);
    toast("已派活");
    emit("sent");
    emit("close");
  } catch (cause) {
    toast((cause instanceof ApiError && ERRORS[cause.code]) || "没有派出去，请重试。", "danger");
  } finally {
    sending.value = false;
  }
}
</script>
