import { defineErrors } from "@yesimbot/foundation";

/** Writing the operator's skills on disk (`Skills.write`, `Skills.remove`). */
export const SKILL_ERRORS = defineErrors({
  skill_invalid: { model: "技能写不进去：名称或说明不合要求，原因见 reason。", user: "技能的名称或说明不合要求。", status: 400 },
  skill_unknown: { model: "没有这个名称的技能。", user: "没有这个技能。", status: 404 },
  skill_not_writable: {
    model: "本实例没有配置可写的技能目录（skillPaths 里没有不限会话的目录）。",
    user: "没有可写的技能目录。",
    status: 409,
  },
});
