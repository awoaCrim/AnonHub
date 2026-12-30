<template>
  <div class="fold">
    <div ref="content" class="fold-body" :class="{ clipped: long && !open }"><slot /></div>
    <button v-if="long" type="button" class="fold-toggle" :aria-expanded="open" @click="open = !open">{{ open ? "收起" : "展开" }}</button>
  </div>
</template>
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";

/** A message taller than this (px) folds to its first 320px (`.clipped`) until opened. */
const FOLD_FROM = 400;

/** Words that fold when they run long: the start shows, the rest one click away. */
const content = ref<HTMLElement>();
const long = ref(false),
  open = ref(false);
let observer: ResizeObserver | undefined;
const measure = () => {
  if (content.value) long.value = content.value.scrollHeight > FOLD_FROM;
};
onMounted(() => {
  measure();
  if (typeof ResizeObserver === "undefined" || !content.value) return;
  // Late layout (fonts, highlighted code, a wider window) can change the height.
  observer = new ResizeObserver(measure);
  observer.observe(content.value);
  if (content.value.firstElementChild) observer.observe(content.value.firstElementChild);
});
onBeforeUnmount(() => observer?.disconnect());
</script>
<style scoped>
@reference "../styles/app.css";

/* Positioned, so what the words place absolutely (a screen reader's label) is clipped with them, not left hanging below. */
.fold-body {
  position: relative;
}
.clipped {
  max-height: 320px;
  overflow: hidden;
  /* The last lines fade out: there is more. */
  mask-image: linear-gradient(to bottom, #000 calc(100% - 64px), transparent);
}
.fold-toggle {
  @apply text-sm font-medium;
  margin-top: 8px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--text);
  cursor: pointer;
}
.fold-toggle:hover {
  text-decoration: underline;
}
</style>
