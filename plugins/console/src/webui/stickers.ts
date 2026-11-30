import { readAdminLoginBody, type AdminAuth } from "../admin-auth.js";
import type { Host } from "../host.js";
import { STICKER_TRASH_PATH, type StickerTrash } from "../shared/stickers.js";
import { sendStoredFile } from "./chat-attachments.js";
import { authorizeOwner } from "./plugins.js";

const ID = /^[a-f0-9]{64}$/;

/** The slice of the sticker module's service the console uses; read through `ctx.get`, with no package dependency. */
interface StickerService {
  listTrashed(): Promise<Array<{ scopeKey: string; id: string; category: string; description: string; deletedAt: string | null }>>;
  restore(scopeKey: string, id: string): Promise<unknown>;
  purge(scopeKey: string, id: string): Promise<unknown>;
  image(scopeKey: string, id: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
}

/** The recycle bin of stickers the model deleted: list, show, restore, delete for good. Owner only. */
export function installStickers(ctx: Host, auth: AdminAuth): void {
  const service = () => ctx.get("yesimbotStickers") as StickerService | undefined;

  ctx.server.get(STICKER_TRASH_PATH, async (http) => {
    if (!authorizeOwner(http, auth)) return;
    const running = service();
    if (!running) {
      http.body = { available: false } satisfies StickerTrash;
      return;
    }
    http.body = {
      available: true,
      items: (await running.listTrashed()).map((row) => ({
        scopeKey: row.scopeKey,
        id: row.id,
        category: row.category,
        description: row.description,
        deletedAt: row.deletedAt ?? "",
      })),
    } satisfies StickerTrash;
  });

  ctx.server.get(`${STICKER_TRASH_PATH}/image`, async (http) => {
    if (!authorizeOwner(http, auth)) return;
    const { scope, id } = http.query;
    const image = validName(scope, id) ? await service()?.image(scope, id as string) : undefined;
    if (!image) {
      http.status = 404;
      http.body = { message: "sticker_not_found" };
      return;
    }
    sendStoredFile(http, image.bytes, undefined, false, true);
  });

  for (const action of ["restore", "purge"] as const) {
    ctx.server.post(`${STICKER_TRASH_PATH}/${action}`, async (http) => {
      if (!authorizeOwner(http, auth, true)) return;
      try {
        const body = (await readAdminLoginBody(http, 4096)) as Record<string, unknown>;
        if (!body || Object.keys(body).some((key) => !["scopeKey", "id"].includes(key)) || !validName(body.scopeKey, body.id))
          throw new Error("invalid_request");
        const running = service();
        if (!running) {
          http.status = 409;
          http.body = { message: "stickers_unavailable" };
          return;
        }
        await running[action](body.scopeKey, body.id as string);
        http.body = { ok: true };
      } catch (cause) {
        const missing = cause instanceof Error && "code" in cause && (cause as { code?: unknown }).code === "sticker_not_found";
        http.status = missing ? 404 : 400;
        http.body = { message: missing ? "sticker_not_found" : "invalid_request" };
      }
    });
  }
}

function validName(scopeKey: unknown, id: unknown): scopeKey is string {
  return typeof scopeKey === "string" && scopeKey.length > 0 && scopeKey.length <= 512 && typeof id === "string" && ID.test(id);
}
