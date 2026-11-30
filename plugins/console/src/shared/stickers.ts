export const STICKER_TRASH_PATH = "/yesimbot/api/v1/stickers/trash";

/** The recycle bin of the sticker module, shared by the server and the browser app. */
export type StickerTrash = { available: false } | { available: true; items: TrashedSticker[] };

/** One sticker the model deleted, as the recycle bin lists it. */
export interface TrashedSticker {
  /** Which library it belongs to; with `id` it names the sticker. */
  scopeKey: string;
  id: string;
  category: string;
  description: string;
  deletedAt: string;
}
