import { defineErrors } from "@yesimbot/foundation";

export const ONEBOT_ERRORS = defineErrors({
  onebot_action_unavailable: { model: "这个 QQ 账号不支持这个操作。", user: "这个 QQ 账号不支持这个操作。", status: 501 },
  onebot_request_failed: {
    model: "QQ 没有完成这个操作，可能已经部分生效；群管理操作常见原因是自己不是本群管理员或对象不在群里。",
    user: "QQ 没有完成这个操作。",
    status: 502,
  },
  onebot_user_id_invalid: { model: "用户 ID 不是有效的 QQ 号。", user: "用户 ID 不是有效的 QQ 号。", status: 400 },
  onebot_reaction_face_unsupported: { model: "这个表情 ID 不在可用列表里，只能用工具说明里列出的表情。", user: "不支持这个表情。", status: 400 },
  onebot_forward_image_invalid: { model: "转发里的图片下载失败。", user: "转发里的图片下载失败。", status: 502 },
});
