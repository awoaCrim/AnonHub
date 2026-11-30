import { errorFields, logger } from "@yesimbot/foundation";
import { generateText, type LanguageModel } from "ai";

import { firstFrameToPng } from "./frames.js";
import type { StickerStore } from "./store.js";
import { normalizeDescription } from "./types.js";

const PROMPT = "用一句话（不超过 60 个字）描述这张表情包：画面里有什么、表达什么情绪、适合在什么场合发。图中有字就带上。只输出这句话。";

/** The auxiliary model the host resolves; it throws when none is configured. */
/**
 * The model that writes descriptions. `chosen`: the owner configured it for this (`describeModel`), so it is trusted to
 * read pictures even when its metadata does not say so (2026-11-30: DeepSeek V4.1 flash described a sticker correctly
 * while its entry declared no modalities); the auxiliary model must declare image input.
 */
export type ResolveDescriberModel = () => {
  readonly model: LanguageModel;
  readonly entry: { readonly modalities?: { readonly input?: readonly string[] } };
  readonly chosen?: boolean;
};

export interface DescribeRun {
  /** The auxiliary model cannot read pictures, so nothing was attempted. */
  readonly unsupported?: boolean;
  readonly described: number;
  readonly failed: number;
}

/** Writes the missing descriptions of the library, one picture at a time, with the auxiliary model. */
export class StickerDescriber {
  private readonly logger = logger("yesimbot.sticker-manager");
  /** Pictures that failed in this process; the next start tries them again. */
  private readonly failed = new Set<string>();
  private running = false;

  public constructor(
    private readonly store: StickerStore,
    private readonly resolveModel: ResolveDescriberModel,
  ) {}

  public async run(signal: AbortSignal): Promise<DescribeRun> {
    if (this.running) return { described: 0, failed: 0 };
    this.running = true;
    try {
      let ref;
      try {
        ref = this.resolveModel();
      } catch (cause) {
        this.logger.warn("sticker_describer.model_unavailable", { ...errorFields(cause) });
        return { described: 0, failed: 0 };
      }
      if (!ref.chosen && !ref.entry.modalities?.input?.includes("image")) {
        this.logger.info("sticker_describer.image_input_unsupported");
        return { unsupported: true, described: 0, failed: 0 };
      }
      let described = 0;
      let failed = 0;
      for (const sticker of await this.store.listUndescribed()) {
        if (signal.aborted) break;
        if (this.failed.has(sticker.id)) continue;
        try {
          const bytes = await this.store.readBytes(sticker, undefined, signal);
          const frame = sticker.mime === "image/gif" ? firstFrameToPng(bytes) : undefined;
          const { text } = await generateText({
            model: ref.model,
            temperature: 0.2,
            maxRetries: 0,
            abortSignal: signal,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: PROMPT },
                  { type: "file", data: frame?.bytes ?? bytes, mediaType: frame?.mediaType ?? sticker.mime },
                ],
              },
            ],
          });
          const description = normalizeDescription(text);
          if (!description) throw new Error("empty_description");
          await this.store.describeUndescribed(sticker.id, description);
          described += 1;
        } catch (cause) {
          if (signal.aborted) break;
          this.failed.add(sticker.id);
          failed += 1;
          this.logger.warn("sticker_describer.failed", { stickerId: sticker.id, ...errorFields(cause) });
        }
      }
      this.logger.info("sticker_describer.finished", { described, failed });
      return { described, failed };
    } finally {
      this.running = false;
    }
  }
}
