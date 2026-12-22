import { getCurrentInstance, onScopeDispose } from "vue";

import { confirmDialog } from "./dialog";
import { toast } from "./toast";

/** How long a page that still holds unsaved edits waits for its save in flight. */
const SAVE_WAIT_MS = 10_000;

/** Whether `busy` turns false within `limit` ms. */
async function settled(busy: () => boolean, limit: number): Promise<boolean> {
  const end = Date.now() + limit;
  while (busy() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
  return !busy();
}

/** One confirmation for all editors mounted on a page, including nested permission editors. */
export function createEditorRegistry() {
  const editors = new Set<{ dirty(): boolean; busy(): boolean }>();
  let pending: Promise<boolean> | undefined;
  const changed = () => [...editors].some((editor) => editor.dirty());
  const busy = () => [...editors].some((editor) => editor.busy());
  return {
    changed,
    busy,
    register(dirty: () => boolean, working: () => boolean) {
      const editor = { dirty, busy: working };
      editors.add(editor);
      return () => {
        editors.delete(editor);
      };
    },
    /** Resolves once the saves on their way are done, or have taken too long. */
    settled: () => settled(busy, SAVE_WAIT_MS),
    async leave(
      confirm = () =>
        confirmDialog({
          title: "修改尚未保存",
          message: "修改尚未保存。是否离开当前页面？",
          confirmLabel: "离开页面",
          cancelLabel: "继续编辑",
          danger: true,
        }),
      wait = SAVE_WAIT_MS,
    ) {
      // A save on its way finishes without its page, so leaving never waits for it (user, 2026-12-22); only edits the page
      // alone still holds do.
      if (!changed()) return true;
      if (busy() && !(await settled(busy, wait))) {
        toast("正在保存，请稍后再切换页面。", "danger");
        return false;
      }
      if (!changed()) return true;
      pending ??= confirm().finally(() => {
        pending = undefined;
      });
      return pending;
    },
  };
}
export const editorRegistry = createEditorRegistry();

/**
 * `dirty`: edits only the page holds, lost if it closes now; a change already being saved is not one. State factories can
 * also run outside components in tests/services, without registering UI guards.
 */
export function trackEditor(dirty: () => boolean, busy: () => boolean) {
  if (!getCurrentInstance() || typeof window === "undefined") return;
  const unregister = editorRegistry.register(dirty, busy);
  const beforeUnload = (event: BeforeUnloadEvent) => {
    if (!dirty() && !busy()) return;
    event.preventDefault();
    event.returnValue = "";
  };
  window.addEventListener("beforeunload", beforeUnload);
  onScopeDispose(() => {
    unregister();
    window.removeEventListener("beforeunload", beforeUnload);
  });
}
