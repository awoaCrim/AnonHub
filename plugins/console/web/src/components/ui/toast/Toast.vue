<script setup lang="ts">
import { reactiveOmit } from "@vueuse/core";
import { ToastRoot, useForwardPropsEmits, type ToastRootProps, type ToastRootEmits } from "reka-ui";
import type { HTMLAttributes } from "vue";

import { cn } from "../../../lib/utils";
const props = defineProps<ToastRootProps & { class?: HTMLAttributes["class"]; variant?: "default" | "destructive" | "warn" }>();
const emits = defineEmits<ToastRootEmits>();
const forwarded = useForwardPropsEmits(reactiveOmit(props, "class", "variant"), emits);
</script>
<template>
  <ToastRoot
    v-bind="forwarded"
    :class="
      cn(
        'group pointer-events-auto relative flex w-full items-center gap-3 overflow-hidden rounded-2xl border border-border bg-background px-5 py-4 text-foreground shadow-md transition-all data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-80 data-[state=open]:slide-in-from-top-full',
        variant === 'destructive' && '[&_.toast-icon]:text-destructive',
        variant === 'warn' && '[&_.toast-icon]:text-warn',
        props.class,
      )
    "
    ><slot
  /></ToastRoot>
</template>
