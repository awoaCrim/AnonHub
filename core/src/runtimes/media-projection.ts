import { EphemeralImageProjectionStore, EphemeralVideoProjectionStore, type AgentPlugin } from "@yesimbot/agent-runtime";

import type { InputImageResolution } from "../messages/index.js";
import type { ImageFailureCode } from "../resources/image-failure.js";
import { fitImageForModel } from "../resources/image-transcode.js";
import { resourceErrorCode, type ChannelResources } from "../resources/index.js";

/** Native video payloads one turn may receive. */
export const VIDEO_READS_PER_TURN = 4;

/** Per-runtime media the model reads once and the runtime then drops: image/video projections and the native-video budget. */
export class MediaProjections {
  public readonly images: EphemeralImageProjectionStore;
  /** Successful native video payloads per live turn. */
  private readonly videoReadTurns = new Map<string, number>();

  public constructor(
    images: EphemeralImageProjectionStore | undefined,
    public readonly videos: EphemeralVideoProjectionStore | undefined,
    private readonly resources: ChannelResources,
    /** Whether `turnId` is the turn the runtime is currently running. */
    private readonly turnIsLive: (turnId: string) => boolean,
  ) {
    this.images = images ?? new EphemeralImageProjectionStore();
  }

  /**
   * Synchronous per-turn reservation of a native video payload, up to `VIDEO_READS_PER_TURN`. It is independent of the
   * projection TTL and of call-id reuse, so a repeated or retried call cannot reset the budget.
   * Failed admissions never reserve, and a later turn may read a retained asset afresh.
   */
  public reserveVideoRead(turnId: string): boolean {
    const used = this.videoReadTurns.get(turnId) ?? 0;
    if (!this.turnIsLive(turnId) || used >= VIDEO_READS_PER_TURN) return false;
    this.videoReadTurns.set(turnId, used + 1);
    return true;
  }

  public releaseVideoRead(turnId: string): void {
    const used = this.videoReadTurns.get(turnId) ?? 0;
    if (used <= 1) this.videoReadTurns.delete(turnId);
    else this.videoReadTurns.set(turnId, used - 1);
  }

  public clearVideos(): void {
    this.videos?.clearAll();
    this.videoReadTurns.clear();
  }

  public clearAll(): void {
    this.images.clearAll();
    this.clearVideos();
  }

  public async resolveInputImage(assetId: string, signal?: AbortSignal): Promise<InputImageResolution> {
    try {
      const opened = await this.resources.openStrict(`asset://${assetId}`, signal);
      const mediaType = this.resources.detectImageMediaType(opened.bytes);
      if (!mediaType) return { error: "not_image" };
      // Larger than a model takes: show it shrunk; the stored original is unchanged.
      const fitted = await fitImageForModel(opened.bytes, mediaType, { signal });
      return fitted ?? { error: "too_large" };
    } catch (cause) {
      const code = resourceErrorCode(cause);
      if (!code) return { error: "resource_unavailable" };
      const error: ImageFailureCode =
        code === "resource_not_found"
          ? "resource_missing"
          : code === "resource_timeout"
            ? "timeout"
            : code === "resource_too_large"
              ? "too_large"
              : code === "resource_read_aborted"
                ? "resource_aborted"
                : code === "resource_unavailable"
                  ? "resource_unavailable"
                  : "download_failed";
      return { error };
    }
  }

  public plugin(): AgentPlugin {
    return {
      name: "core.image-projection",
      onTurnFinish: (_result, context) => {
        this.images.clearTurn(context.turnId);
        this.videos?.clearTurn(context.turnId);
        this.videoReadTurns.delete(context.turnId);
      },
      stop: () => this.clearAll(),
    };
  }
}
