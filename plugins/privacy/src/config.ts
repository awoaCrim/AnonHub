import { defineModuleConfig } from "@yesimbot/foundation";
import { z } from "zod/v4";

/** Personal data a request can have masked, each switched on by itself; the first four are found by rules too, the rest only by the local model. */
export const PERSONAL_KINDS = {
  email: "邮箱",
  phone: "手机号",
  id_card: "身份证号",
  bank_card: "银行卡号",
  name: "人名",
  address: "地址",
  account: "账号（QQ 号、微信号等）",
  date: "个人日期（生日、证件日期等）",
  ip: "IP 地址",
  url: "网址",
} as const;

export const moduleConfig = defineModuleConfig(
  "yesimbot-privacy",
  z.looseObject({
    secrets: z.boolean().default(true).meta({ title: "密钥、令牌与密码" }),
    personal: z
      .array(
        z.union(
          Object.entries(PERSONAL_KINDS).map(([kind, title]) => z.literal(kind).meta({ title })) as unknown as [
            z.ZodLiteral<PersonalKind>,
            ...z.ZodLiteral<PersonalKind>[],
          ],
        ),
      )
      .default([])
      .meta({ title: "个人信息" }),
    words: z.array(z.string().trim().min(2)).default([]).meta({ title: "总是打码的词" }),
    model: z.boolean().default(false).meta({ title: "本地识别模型" }),
    modelSource: z
      .url({ protocol: /^https$/ })
      .default("https://huggingface.co")
      .meta({ title: "模型下载地址" }),
    minScore: z.number().min(0.5).max(0.99).default(0.8).meta({ title: "识别阈值" }),
  }),
);

export type PersonalKind = keyof typeof PERSONAL_KINDS;

export type Config = z.output<typeof moduleConfig.schema>;
