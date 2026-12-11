import { errorUserText } from "koishi-plugin-yesimbot/kernel";
import { z } from "zod/v4";

import { readAdminLoginBody, type AdminAuth } from "../admin-auth.js";
import type { Host } from "../host.js";
import { PRIVACY_PREVIEW_MAX, PRIVACY_PREVIEW_PATH, type PrivacyPreview, type PrivacySnapshot } from "../shared/privacy.js";
import { authorizeOwner } from "./plugins.js";
import type { TopicRegistry } from "./topics.js";

const PREVIEW_BODY = z.strictObject({ text: z.string().min(1).max(PRIVACY_PREVIEW_MAX) });

/** The slice of the privacy extension's service the console uses; read through `ctx.get`, with no package dependency. */
interface PrivacyService {
  snapshot(): PrivacySnapshot;
  subscribe(listener: () => void): () => void;
  preview(text: string): Promise<string>;
}

/** 设置 › 隐私: the `privacy` topic while the extension runs, and the preview of a text. Owner only. */
export function installPrivacy(ctx: Host, auth: AdminAuth, topics: TopicRegistry): void {
  ctx.inject(["yesimbotPrivacy"], (scope) => {
    const privacy = scope.get("yesimbotPrivacy") as PrivacyService;
    scope.on(
      "dispose",
      topics.register({
        name: "privacy",
        authorize: (session) => session.role !== "member",
        get: async () => privacy.snapshot(),
        subscribe: (listener) => privacy.subscribe(listener),
      }),
    );
  });
  ctx.server.post(PRIVACY_PREVIEW_PATH, async (http) => {
    if (!authorizeOwner(http, auth, true)) return;
    const body = PREVIEW_BODY.safeParse(await readAdminLoginBody(http, PRIVACY_PREVIEW_MAX * 4 + 64).catch(() => undefined));
    if (!body.success) {
      http.status = 400;
      http.body = { message: "invalid_request" };
      return;
    }
    const privacy = ctx.get("yesimbotPrivacy") as PrivacyService | undefined;
    if (!privacy) {
      http.status = 409;
      http.body = { message: "privacy_unavailable" };
      return;
    }
    try {
      http.body = { text: await privacy.preview(body.data.text) } satisfies PrivacyPreview;
    } catch (cause) {
      // The local model, switched on, cannot look at it: say why, as a request would be held back.
      http.status = 503;
      http.body = { message: errorUserText(cause) ?? "privacy_unavailable" };
    }
  });
}
