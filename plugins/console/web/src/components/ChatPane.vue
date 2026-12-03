<template>
  <section class="web-chat"><slot /></section>
</template>
<style scoped>
/* It fills the pane the 对话 page gives it: one centred column for messages and the composer. */
/* The column's side margins; on a computer wide enough to clear the side panel's toggle in the top corner. */
.web-chat {
  --gutter: max(24px, calc((100% - var(--column)) / 2));
}
@media (min-width: 901px) {
  .web-chat {
    --gutter: max(56px, calc((100% - var(--column)) / 2));
  }
}
.web-chat {
  --column: 680px;
  container: chat / inline-size;
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
}

/* Keep message, composer and Markdown overflow scrollable without visible tracks. Two rules, not one list: the
   built stylesheet kept only `.web-chat` of the list, so everything inside it fell back to the app's thin
   scrollbar, which Windows draws with arrows. */
.web-chat {
  scrollbar-width: none;
}
.web-chat :deep(*) {
  scrollbar-width: none;
}
.web-chat::-webkit-scrollbar,
.web-chat :deep(*::-webkit-scrollbar) {
  display: none;
}
</style>
