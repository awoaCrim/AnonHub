<template>
  <Transition name="reconnect">
    <div v-if="shown" class="reconnect-overlay" role="status" aria-live="polite">
      <div class="reconnect-card">
        <LoaderCircle class="reconnect-spinner" aria-hidden="true" />
        <p class="reconnect-title">正在重新连接…</p>
        <p class="reconnect-note" aria-live="off">已断开 {{ formatDuration(elapsed) }}</p>
        <Button variant="outline" size="sm" class="mt-2 rounded-full" @click="emit('retry')">立即重试</Button>
      </div>
    </div>
  </Transition>
</template>
<script setup lang="ts">
import { Loader as LoaderCircle } from "reicon-vue";
import { onScopeDispose, ref, watch } from "vue";

import { Button } from "../components/ui/button";
import { formatDuration } from "../lib/duration";
import { delayedFlag } from "./delayed-flag";

/**
 * The one disconnect notice for the shell.
 * A short drop stays silent; a longer one covers the page with a translucent loading layer until the live stream is back,
 * with how long it has been and a way to try at once.
 */
const props = withDefaults(defineProps<{ reconnecting: boolean; delay?: number }>(), { delay: 1200 });
const emit = defineEmits<{ retry: [] }>();
const shown = delayedFlag(() => props.reconnecting, props.delay);
/** Since the stream dropped, in ms; counted by the clock, as a page in the background is woken less often. */
const elapsed = ref(0);
let timer: ReturnType<typeof setInterval> | undefined;
watch(
  () => props.reconnecting,
  (dropped) => {
    clearInterval(timer);
    if (!dropped) return;
    const since = Date.now();
    elapsed.value = 0;
    timer = setInterval(() => (elapsed.value = Date.now() - since), 1000);
  },
  { immediate: true },
);
onScopeDispose(() => clearInterval(timer));
</script>
<style scoped>
.reconnect-overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: grid;
  place-items: center;
  padding: 16px;
  background: color-mix(in srgb, var(--bg) 62%, transparent);
  backdrop-filter: blur(3px);
  -webkit-backdrop-filter: blur(3px);
}
.reconnect-card {
  display: grid;
  justify-items: center;
  gap: 8px;
  max-width: 320px;
  padding: 24px 28px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: 0 8px 28px rgb(0 0 0 / 10%);
  text-align: center;
}
.reconnect-spinner {
  width: 28px;
  height: 28px;
  margin-bottom: 4px;
  color: var(--text-2);
  animation: reconnect-spin 0.9s linear infinite;
}
.reconnect-title {
  font-size: 18px;
  font-weight: 600;
  color: var(--text);
}
.reconnect-note {
  font-size: 14px;
  color: var(--text-3);
}
.reconnect-enter-active,
.reconnect-leave-active {
  transition: opacity 0.25s ease;
}
.reconnect-enter-from,
.reconnect-leave-to {
  opacity: 0;
}
@keyframes reconnect-spin {
  to {
    transform: rotate(360deg);
  }
}
@media (prefers-reduced-motion: reduce) {
  .reconnect-spinner {
    animation-duration: 2.4s;
  }
  .reconnect-enter-active,
  .reconnect-leave-active {
    transition: none;
  }
}
</style>
