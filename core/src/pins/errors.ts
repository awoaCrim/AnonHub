import { defineErrors } from "@yesimbot/foundation";

export const PIN_ERRORS = defineErrors({
  pin_missing: { model: "清单里没有这个 id，不带参数调用 pin 可以看全部。", user: "找不到这件事。", status: 404 },
});
