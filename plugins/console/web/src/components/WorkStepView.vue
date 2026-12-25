<template>
  <article class="step" :class="step.status">
    <header class="step-head">
      <p class="step-kicker">
        <span class="step-icon" aria-hidden="true"
          ><LoaderCircle v-if="step.status === 'running'" class="size-4 animate-spin" /><component :is="stepIcon(step.tool)" v-else class="size-4"
        /></span>
        <span class="step-tool">{{ view.label }}</span>
        <span>第 {{ index + 1 }} 步</span>
        <span class="step-status">{{ STEP_STATUS[step.status] }}</span>
        <time v-if="step.at" class="step-time">{{ formatTime(step.at, "clock") }}</time>
      </p>
      <h3 class="step-summary" :class="{ mono: !!view.command && !view.intent }">{{ view.summary || view.label }}</h3>
      <p v-if="view.meta.length" class="step-facts">{{ view.meta.join(" · ") }}</p>
    </header>
    <template v-for="(picture, at) in view.pictures" :key="picture.uri">
      <p v-if="gone.has(picture.uri)" class="step-note">图片已经不在了</p>
      <button v-else type="button" class="step-picture" :aria-label="`放大${view.summary || view.label}`" @click="open(picture, at)">
        <img
          :src="pictureUrl(task, picture)"
          :alt="view.summary || view.label"
          :width="picture.width"
          :height="picture.height"
          @error="gone.add(picture.uri)"
        />
        <template v-if="picture.width && picture.height">
          <span
            v-for="(point, index) in picture.points"
            :key="index"
            class="step-point"
            :style="{ left: `${(point.x / picture.width) * 100}%`, top: `${(point.y / picture.height) * 100}%` }"
            aria-hidden="true"
          ></span>
        </template>
      </button>
    </template>
    <section v-if="view.command && view.command.trim() !== view.summary" class="step-block">
      <h4>命令</h4>
      <pre class="step-code"><span class="select-none text-muted-foreground" aria-hidden="true">$ </span>{{ view.command }}</pre>
    </section>
    <section v-if="view.input" class="step-block">
      <h4>参数</h4>
      <pre class="step-code">{{ view.input }}</pre>
    </section>
    <section v-for="block in view.outputs" :key="block.label" class="step-block">
      <h4>{{ block.label }}</h4>
      <pre class="step-code" :class="{ error: block.error }">{{ block.text }}</pre>
    </section>
    <p v-if="step.status === 'running'" class="step-note">还在执行，结束后显示输出。</p>
  </article>
</template>
<script setup lang="ts">
import { Loader as LoaderCircle } from "reicon-vue";
import { computed, reactive } from "vue";

import type { ChatAttachment } from "../../../src/shared/chat";
import type { WorkStep } from "../../../src/shared/work";
import { formatTime } from "../lib/format";
import { describeStep, pictureUrl, STEP_STATUS, stepIcon, type StepPicture } from "../lib/work-steps";

/**
 * One tool call of the bot's work, opened from its tab: what the call did on top, then the picture it took, made or
 * looked at (user, 2026-12-25), with a ring where an action hit, then its full command or input and its output.
 */
const props = defineProps<{ task: string; step: WorkStep; index: number }>();
const emit = defineEmits<{ open: [picture: ChatAttachment] }>();
const view = computed(() => describeStep(props.step));
/** Pictures that are no longer kept. */
const gone = reactive(new Set<string>());
function open(picture: StepPicture, at: number) {
  const name = `第 ${props.index + 1} 步 ${view.value.summary || view.value.label}${at ? ` ${at + 1}` : ""}`;
  emit("open", { kind: "image", name, url: pictureUrl(props.task, picture) });
}
</script>
<style scoped>
@reference "../styles/app.css";

.step {
  display: grid;
  gap: 20px;
  min-width: 0;
}
.step-head {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.step-kicker {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 12px;
  color: var(--text-3);
  font-size: 14px;
}
.step-icon {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  border-radius: 999px;
  background: var(--group);
  color: var(--text-2);
}
.running .step-icon {
  @apply text-primary;
}
.step-tool {
  color: var(--text);
  font-weight: 600;
}
.failed .step-status {
  color: var(--danger);
}
.step-time {
  font-variant-numeric: tabular-nums;
}
.step-summary {
  color: var(--text);
  font-size: 18px;
  font-weight: 600;
  line-height: 1.4;
  letter-spacing: -0.01em;
  overflow-wrap: anywhere;
}
.step-summary.mono {
  font-family: var(--mono);
  font-size: 16px;
  font-weight: 500;
}
.step-facts {
  color: var(--text-2);
  font-size: 14px;
  overflow-wrap: anywhere;
}
.step-picture {
  position: relative;
  justify-self: start;
  max-width: 100%;
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid var(--line);
  cursor: zoom-in;
}
.step-picture:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}
.step-picture img {
  display: block;
  width: auto;
  max-width: 100%;
  height: auto;
  max-height: 60dvh;
}
/* Readable on a light and on a dark page alike. */
.step-point {
  position: absolute;
  width: 28px;
  height: 28px;
  margin: -14px 0 0 -14px;
  border: 2px solid #fff;
  border-radius: 999px;
  box-shadow:
    0 0 0 2px rgb(0 0 0 / 75%),
    inset 0 0 0 1px rgb(0 0 0 / 40%);
  pointer-events: none;
}
.step-block {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.step-block h4 {
  color: var(--text-3);
  font-size: 14px;
  font-weight: 500;
}
.step-code {
  margin: 0;
  padding: 12px 12px;
  border-radius: 12px;
  background: var(--group);
  color: var(--text);
  font-family: var(--mono);
  font-size: 14px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.step-code.error {
  color: var(--danger);
}
.step-note {
  color: var(--text-3);
  font-size: 14px;
}
</style>
