<template>
  <ToastProvider>
    <Toast
      v-for="item in toasts"
      :key="item.id"
      :open="true"
      :duration="item.duration"
      :variant="item.tone === 'danger' ? 'destructive' : item.tone === 'warn' ? 'warn' : 'default'"
      @update:open="!$event && dismissToast(item.id)"
    >
      <component :is="item.tone === 'ok' ? Check : Danger" class="toast-icon size-[18px] shrink-0" aria-hidden="true" />
      <!-- A long text takes the whole width, its action below it. -->
      <div class="flex min-w-0 flex-1 gap-3" :class="item.text.length > LONG_TEXT ? 'flex-col items-start' : 'items-center'">
        <ToastTitle class="min-w-0 break-words text-sm" :class="{ 'flex-1': item.text.length <= LONG_TEXT }">{{ item.text }}</ToastTitle>
        <ToastAction v-if="item.action" as-child :alt-text="item.action.label"
          ><Button variant="outline" size="sm" class="rounded-full" @click="runAction(item.id, item.action.run)">{{ item.action.label }}</Button></ToastAction
        >
      </div>
      <ToastClose as-child
        ><Button
          variant="ghost"
          size="icon-sm"
          aria-label="关闭通知"
          class="opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
          @click="dismissToast(item.id)"
          ><Icon name="close"
        /></Button>
      </ToastClose>
    </Toast>
    <ToastViewport class="fixed top-0 right-0 z-[100] flex max-h-screen w-full flex-col gap-2 p-4 sm:top-4 sm:right-4 sm:max-w-sm" />
  </ToastProvider>
</template>
<script setup lang="ts">
import { Check, Danger } from "reicon-vue";
import { onBeforeUnmount } from "vue";

import { Button } from "../components/ui/button";
import { Toast, ToastAction, ToastProvider, ToastViewport, ToastTitle, ToastClose } from "../components/ui/toast";
import { dismissToast, toasts } from "../lib/toast";
import Icon from "./Icon.vue";

/** Characters a text may have beside its action. */
const LONG_TEXT = 24;
function runAction(id: number, run: () => void) {
  dismissToast(id);
  run();
}
onBeforeUnmount(() => toasts.splice(0));
</script>
