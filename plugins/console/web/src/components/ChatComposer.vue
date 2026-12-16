<template>
  <form class="composer" :aria-label="label" @submit.prevent="emit('submit')">
    <slot name="above" />
    <div class="field" :class="{ disabled, plain: !$slots.before, ready, voice: voice.supported }">
      <slot name="before" />
      <label class="sr-only" :for="inputId">消息</label>
      <Textarea
        :id="inputId"
        ref="input"
        class="min-h-0 border-0 bg-transparent dark:bg-transparent shadow-none focus-visible:ring-0"
        v-model="draft"
        :rows="inputRows"
        wrap="off"
        maxlength="32000"
        :placeholder="placeholder"
        :disabled="disabled"
        @keydown="keydown"
      ></Textarea>
      <slot name="after" />
      <Button
        v-if="voice.supported"
        variant="ghost"
        size="icon"
        type="button"
        class="tool voice"
        :class="{ listening: voice.listening.value }"
        :disabled="disabled"
        :aria-pressed="voice.listening.value"
        :aria-label="voice.listening.value ? '停止语音输入' : '语音输入'"
        :title="voice.listening.value ? '停止语音输入' : '语音输入'"
        @click="voice.toggle()"
        ><Mic class="size-5"
      /></Button>
      <Button
        v-if="stoppable"
        variant="secondary"
        class="send"
        type="button"
        :disabled="stopping"
        aria-label="停止回复"
        title="停止本轮回复"
        @click="emit('stop')"
      >
        <Square weight="Filled" />
      </Button>
      <Button v-else variant="default" class="send submit" type="submit" :disabled="!ready" aria-label="发送">
        <ArrowUp class="size-4" /><span class="sr-only">发送</span>
      </Button>
    </div>
    <p v-if="error" class="composer-error" role="alert">{{ error }}</p>
  </form>
</template>
<script setup lang="ts">
import { ArrowUp, Microphone as Mic, Stop as Square } from "reicon-vue";
import { computed, ref } from "vue";

import { toast } from "../lib/toast";
import { useVoiceInput } from "../lib/voice-input";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

/** Where a message is typed, in the private chat and in a group. Listeners and classes go to the form. It stands in a `.web-chat`. */
defineProps<{
  inputId: string;
  label: string;
  placeholder: string;
  disabled?: boolean;
  ready: boolean;
  stoppable?: boolean;
  stopping?: boolean;
  error?: string;
}>();
const emit = defineEmits<{ submit: []; stop: [] }>();
const draft = defineModel<string>({ required: true });
const input = ref<{ $el: HTMLTextAreaElement }>();
const voice = useVoiceInput(draft, (message) => toast(message, "danger"));
/**
 * Typed text stays on its line and scrolls sideways instead of wrapping;
 * only line breaks the user types add rows, up to six.
 */
const inputRows = computed(() => Math.min(6, Math.max(1, draft.value.split("\n").length)));

function keydown(event: KeyboardEvent) {
  // Enter while an input method is composing picks a candidate, it does not send.
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  emit("submit");
}
defineExpose({ field: () => input.value?.$el });
</script>
<style scoped>
@reference "../styles/app.css";

/* The composer: one white pill floating over the page, every control on the text's row. */
.composer {
  position: relative;
  display: grid;
  gap: 0;
  margin: 0 var(--gutter) max(20px, env(safe-area-inset-bottom));
  padding: 4px;
  border: 1px solid var(--composer-border);
  border-radius: 26px;
  @apply bg-card;
  box-shadow: var(--composer-shadow);
  flex-shrink: 0;
  transition: border-color 0.15s;
}
.composer:focus-within {
  border-color: var(--line-strong);
}
/* The text grows upward to six lines; the buttons stay on its last line. */
.field {
  display: flex;
  align-items: flex-end;
  gap: 4px;
  min-height: 44px;
}
.field.disabled {
  opacity: 0.6;
}
.tool {
  @apply rounded-full text-muted-foreground;
  flex: none;
  margin: 4px 0;
}
.tool:hover {
  @apply text-foreground;
}
.voice.listening {
  @apply text-destructive;
  animation: blink 1.2s infinite ease-in-out;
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
.field textarea {
  flex: 1;
  min-width: 0;
  align-self: center;
  padding: 12px 8px;
  font-size: 16px;
  line-height: 1.5;
  resize: none;
  /* One line per typed line: long text scrolls sideways, without a visible track. */
  white-space: pre;
  overflow-wrap: normal;
  overflow-x: auto;
  scrollbar-width: none;
}
.field textarea::-webkit-scrollbar {
  display: none;
}
.field textarea::placeholder {
  @apply text-muted-foreground;
}
.send {
  @apply rounded-full;
  flex: none;
  width: 36px;
  height: 36px;
  margin: 4px;
  padding: 0;
}
/* Black whether or not there is something to send yet (user's layout, 2026-12-02). */
.send:disabled {
  opacity: 1;
}
.send .icon {
  width: 16px;
  height: 16px;
}
.composer-error {
  @apply text-xs text-destructive;
  margin: 0;
  padding: 4px 12px 8px;
}
/* On a phone, as phone chat apps do: one row, ＋ on the left, the words wrapping and growing upward to six lines, and
   on the right the voice button while there is nothing to send, the send button once there is. */
@container chat (max-width: 520px) {
  .field textarea {
    field-sizing: content;
    min-height: 44px;
    max-height: calc(6 * 1.5em + 24px);
    padding: 10px 4px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    overflow-x: hidden;
    overflow-y: auto;
  }
  .field.voice:not(.ready) .submit,
  .field.ready .voice {
    display: none;
  }
}
@media (max-width: 640px) {
  .composer {
    margin: 0 12px max(12px, env(safe-area-inset-bottom));
    border-radius: 24px;
  }
}
</style>
