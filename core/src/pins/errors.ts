import { defineErrors } from "@yesimbot/foundation";

export const PIN_ERRORS = defineErrors({
  pin_missing: { model: "清单里没有这个 id，不带参数调用 pin 可以看全部。", user: "找不到这件事。", status: 404 },
  pin_untold: {
    model: "这是心跳留着还没告诉对方的结果，不能改；过时了或不用说了就用 done=true 划掉。",
    user: "这一条不能修改。",
    status: 409,
  },
  pin_full: {
    model: "清单已经记满，没有记下这一条。先把做完或不再成立的划掉，或把几条合成一条，再记新的。",
    user: "钉住清单已经记满。",
    status: 409,
  },
});
