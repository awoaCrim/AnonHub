import { defineErrors } from "@yesimbot/foundation";

/** A request held back because the local model, switched on, cannot look at it (magpie holds them back the same way). */
export const PRIVACY_ERRORS = defineErrors({
  privacy_model_unavailable: {
    model: "本地隐私识别模型不可用，这次请求没有发出。",
    user: "本地隐私识别模型下载或加载失败，模型请求已拦下；检查隐私保护的模型下载地址，或关掉本地识别模型。",
    status: 503,
    retryable: true,
  },
  privacy_text_unreadable: {
    model: "本地隐私识别模型读不了这段文字，这次请求没有发出。",
    user: "本地隐私识别模型读不了请求里的一段文字，模型请求已拦下。",
    status: 500,
  },
});
