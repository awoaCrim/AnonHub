/** 设置 › 隐私 (koishi-plugin-yesimbot-privacy): what was masked, and a text as a request would send it. */
export const PRIVACY_PREVIEW_PATH = "/yesimbot/api/v1/privacy/preview";

/** The longest text the preview takes. */
export const PRIVACY_PREVIEW_MAX = 20_000;

/** The different values masked in the last 24 hours by kind, and the local model's state when it is on. */
export interface PrivacySnapshot {
  readonly masked: ReadonlyArray<{ readonly label: string; readonly count: number }>;
  readonly lastAt?: number;
  readonly model?: { readonly state: "idle" | "loading" | "ready" | "failed"; readonly error?: string };
}

export interface PrivacyPreview {
  readonly text: string;
}
