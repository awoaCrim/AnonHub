import { reactive } from "vue";

import { STICKER_TRASH_PATH, type StickerTrash, type TrashedSticker } from "../../../src/shared/stickers";
import { api, ApiError } from "../lib/api";

export function stickerTrashError(error: unknown): string {
  const code = error instanceof ApiError ? error.code : "";
  return (
    (
      {
        sticker_not_found: "这张表情包已经不在回收站了。",
        stickers_unavailable: "表情包扩展没有运行。",
      } as Record<string, string>
    )[code] ?? "操作没有成功，请稍后重试。"
  );
}

export function stickerImageUrl(item: Pick<TrashedSticker, "scopeKey" | "id">): string {
  return `${STICKER_TRASH_PATH}/image?scope=${encodeURIComponent(item.scopeKey)}&id=${item.id}`;
}

/** Page-local state of the recycle bin. A restore or a purge drops that one row; the list is never blanked and reloaded. */
export function createStickerTrash(options: { request?: typeof api } = {}) {
  const request = options.request ?? api;
  const state = reactive({ trash: undefined as StickerTrash | undefined, loading: false, busy: "", error: "" });
  const controller = new AbortController();

  async function load() {
    state.loading = true;
    try {
      state.trash = await request<StickerTrash>(STICKER_TRASH_PATH, undefined, { fresh: true, signal: controller.signal });
      state.error = "";
    } catch (error) {
      if (!controller.signal.aborted) state.error = stickerTrashError(error);
    } finally {
      if (!controller.signal.aborted) state.loading = false;
    }
  }

  async function act(action: "restore" | "purge", item: TrashedSticker): Promise<boolean> {
    if (state.busy) return false;
    state.busy = item.id + item.scopeKey;
    try {
      await request(`${STICKER_TRASH_PATH}/${action}`, { scopeKey: item.scopeKey, id: item.id }, { signal: controller.signal });
      if (state.trash?.available) state.trash.items = state.trash.items.filter((row) => row.id !== item.id || row.scopeKey !== item.scopeKey);
      state.error = "";
      return true;
    } catch (error) {
      if (!controller.signal.aborted) {
        state.error = stickerTrashError(error);
        // The row is already gone from the bin: drop it here too.
        if (error instanceof ApiError && error.code === "sticker_not_found" && state.trash?.available)
          state.trash.items = state.trash.items.filter((row) => row.id !== item.id || row.scopeKey !== item.scopeKey);
      }
      return false;
    } finally {
      state.busy = "";
    }
  }

  return {
    state,
    load,
    restore: (item: TrashedSticker) => act("restore", item),
    purge: (item: TrashedSticker) => act("purge", item),
    dispose: () => controller.abort(),
  };
}
