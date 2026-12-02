<script setup lang="ts">
import { WINDOW_EDGES, type WindowEdge } from "../../../lib/window-frame";

/** The invisible strips along a window's edges that resize it. */
const emit = defineEmits<{ resize: [event: PointerEvent, edge: WindowEdge] }>();
</script>

<template>
  <span
    v-for="edge in WINDOW_EDGES"
    :key="edge"
    class="window-edge"
    :class="edge"
    data-window-fixed
    aria-hidden="true"
    @pointerdown="emit('resize', $event, edge)"
  ></span>
</template>

<style scoped>
.window-edge {
  position: absolute;
  z-index: 1;
}
.n,
.s {
  right: 12px;
  left: 12px;
  height: 8px;
  cursor: ns-resize;
}
.e,
.w {
  top: 12px;
  bottom: 12px;
  width: 8px;
  cursor: ew-resize;
}
.ne,
.nw,
.se,
.sw {
  width: 16px;
  height: 16px;
}
.n,
.ne,
.nw {
  top: -4px;
}
.s,
.se,
.sw {
  bottom: -4px;
}
.e,
.ne,
.se {
  right: -4px;
}
.w,
.nw,
.sw {
  left: -4px;
}
.ne,
.sw {
  cursor: nesw-resize;
}
.nw,
.se {
  cursor: nwse-resize;
}
</style>
