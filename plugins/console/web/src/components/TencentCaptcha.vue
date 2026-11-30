<template>
  <div ref="box"></div>
</template>

<script lang="ts" setup>
import { onBeforeUnmount, onMounted, ref } from "vue";

import type { NapCatCaptcha } from "../../../src/shared/napcat";
import { showTencentCaptcha, type CaptchaResult } from "../lib/tencent-captcha";

const props = defineProps<{ captcha: NapCatCaptcha }>();
const emit = defineEmits<{ done: [result: CaptchaResult | undefined] }>();
const box = ref<HTMLElement>();
let mounted = false;

onMounted(async () => {
  mounted = true;
  if (!box.value) return;
  const result = await showTencentCaptcha(box.value, props.captcha);
  if (mounted) emit("done", result);
});
onBeforeUnmount(() => {
  mounted = false;
});
</script>
