import { useEventListener, useMediaQuery } from "@vueuse/core";
import { computed, reactive, type CSSProperties } from "vue";

/** A window's edges and corners, as the compass names a resize cursor has. */
export const WINDOW_EDGES = ["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const;

export type WindowEdge = (typeof WINDOW_EDGES)[number];

/** How much of a window's top edge moves it, where nothing else is to be clicked. */
const BAR_HEIGHT = 56;
/** What stays on the screen however far a window is moved, so it can always be taken back. */
const KEEP = 80;
const MIN_WIDTH = 320;
const MIN_HEIGHT = 200;
/** Taking hold of one of these uses it; it never moves the window. */
const CONTROLS =
  "button, a, input, textarea, select, label, [role=button], [role=tab], [role=switch], [role=combobox], [contenteditable=true], [data-window-fixed]";

/**
 * Moves and resizes a centred window with a mouse or a pen (user, 2026-12-02): its top strip moves it, its edges resize
 * it, a double click on the strip puts it back. The window stays centred in the layout: `frame` carries the distance
 * from there, so content that grows still grows around the middle. Touch screens and phones keep the layout's own place.
 */
export function useWindowFrame() {
  const enabled = useMediaQuery("(pointer: fine) and (min-width: 761px)");
  const place = reactive({ x: 0, y: 0, width: 0, height: 0 });
  const frame = computed<CSSProperties>(() => (enabled.value && (place.x || place.y) ? { translate: `${place.x}px ${place.y}px` } : {}));
  /** The resized box; the sizes a window's classes give it step aside. */
  const box = computed<CSSProperties>(() =>
    enabled.value && place.width ? { width: `${place.width}px`, height: `${place.height}px`, maxWidth: "none", maxHeight: "none" } : {},
  );
  function reset() {
    Object.assign(place, { x: 0, y: 0, width: 0, height: 0 });
  }
  /** Follows the pointer until it is let go; `step` gets how far it came. */
  function follow(event: PointerEvent, step: (dx: number, dy: number) => void) {
    event.preventDefault();
    const move = (next: PointerEvent) => next.pointerId === event.pointerId && step(next.clientX - event.clientX, next.clientY - event.clientY);
    const controller = new AbortController();
    const end = () => {
      controller.abort();
      document.documentElement.classList.remove("window-moving");
    };
    document.documentElement.classList.add("window-moving");
    window.addEventListener("pointermove", move, { signal: controller.signal });
    for (const name of ["pointerup", "pointercancel", "blur"] as const) window.addEventListener(name, end, { signal: controller.signal });
  }
  const between = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));

  function startMove(event: PointerEvent) {
    const target = event.target as HTMLElement;
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    if (!enabled.value || event.button || event.clientY - rect.top > BAR_HEIGHT || target.closest(CONTROLS)) return;
    const from = { ...place };
    follow(event, (dx, dy) => {
      place.x = from.x + between(dx, KEEP - rect.right, innerWidth - KEEP - rect.left);
      place.y = from.y + between(dy, -rect.top, innerHeight - BAR_HEIGHT - rect.top);
    });
  }
  /** From one of the `WindowEdges` directly inside the window. */
  function startResize(event: PointerEvent, edge: WindowEdge) {
    if (!enabled.value || event.button) return;
    const rect = (event.currentTarget as HTMLElement).parentElement!.getBoundingClientRect();
    const from = { ...place };
    follow(event, (dx, dy) => {
      const right = edge.includes("e") ? between(rect.right + dx, rect.left + MIN_WIDTH, innerWidth) : rect.right;
      const left = edge.includes("w") ? between(rect.left + dx, 0, rect.right - MIN_WIDTH) : rect.left;
      const bottom = edge.includes("s") ? between(rect.bottom + dy, rect.top + MIN_HEIGHT, innerHeight) : rect.bottom;
      const top = edge.includes("n") ? between(rect.top + dy, 0, rect.bottom - MIN_HEIGHT) : rect.top;
      // Centred, a window that grows moves both edges: half of the change brings the far one back to its place.
      Object.assign(place, {
        width: right - left,
        height: bottom - top,
        x: from.x + (left + right - rect.left - rect.right) / 2,
        y: from.y + (top + bottom - rect.top - rect.bottom) / 2,
      });
    });
  }
  function doubleClick(event: MouseEvent) {
    const top = (event.currentTarget as HTMLElement).getBoundingClientRect().top;
    if (event.clientY - top <= BAR_HEIGHT && !(event.target as HTMLElement).closest(CONTROLS)) reset();
  }
  // A smaller browser window could leave it out of reach.
  useEventListener("resize", reset);
  return { enabled, frame, box, startMove, startResize, doubleClick };
}
