<script setup lang="ts">
import { reactiveOmit } from "@vueuse/core";
import { X } from "reicon-vue";
import type { DialogContentEmits, DialogContentProps } from "reka-ui";
import { DialogClose, DialogContent, DialogPortal, useForwardPropsEmits } from "reka-ui";
import type { HTMLAttributes } from "vue";

import { DialogLayer } from "../../../lib/dialog-layers";
import { cn } from "../../../lib/utils";
import { useWindowFrame } from "../../../lib/window-frame";
import { Button } from "../button";
import DialogOverlay from "./DialogOverlay.vue";
import WindowEdges from "./WindowEdges.vue";

defineOptions({
  inheritAttrs: false,
});

/**
 * `class` styles the dialog's box, which also scrolls; the close button and the window's own actions (slot `actions`)
 * sit outside the scrolling part, so they stay in the corner however far the dialog is scrolled. The positioned frame
 * shrinks to the box and is centred on the screen; its top strip moves it and its edges resize it.
 */
const props = withDefaults(defineProps<DialogContentProps & { class?: HTMLAttributes["class"]; showCloseButton?: boolean }>(), {
  showCloseButton: true,
});
const emits = defineEmits<DialogContentEmits>();

const delegatedProps = reactiveOmit(props, "class");

const forwarded = useForwardPropsEmits(delegatedProps, emits);
const { enabled, frame, box, startMove, startResize, doubleClick } = useWindowFrame();
</script>

<template>
  <DialogPortal>
    <DialogOverlay />
    <DialogContent
      data-slot="dialog-content"
      v-bind="{ ...$attrs, ...forwarded }"
      class="data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 fixed inset-0 z-50 m-auto h-fit w-fit transition-none duration-200 focus:outline-hidden"
      :style="frame"
      @pointerdown="startMove"
      @dblclick="doubleClick"
    >
      <DialogLayer />
      <div
        data-slot="dialog-body"
        :style="box"
        :class="
          cn(
            'bg-background grid max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] gap-4 overflow-y-auto overscroll-contain rounded-lg border p-6 shadow-lg *:min-w-0 sm:max-w-lg',
            props.class,
          )
        "
      >
        <slot />
      </div>

      <div v-if="showCloseButton || $slots.actions" data-slot="dialog-actions" class="absolute top-3 right-3 z-2 flex gap-1 rounded-full">
        <slot name="actions" />
        <DialogClose v-if="showCloseButton" as-child>
          <Button variant="ghost" size="icon-sm" data-slot="dialog-close" class="rounded-full">
            <X class="size-4" />
            <span class="sr-only">关闭</span>
          </Button>
        </DialogClose>
      </div>
      <WindowEdges v-if="enabled" @resize="startResize" />
    </DialogContent>
  </DialogPortal>
</template>
