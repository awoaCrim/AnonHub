/** Core's settings: the zod definition of `koishi.yml`'s `yesimbot` entry and the plain shapes the kernel reads. */
import { REPLY_TRIGGER_DEFAULTS } from "@yesimbot/contracts/reply-triggers";
import { TASK_MODEL_NOTE_MAX } from "@yesimbot/contracts/tools";
import { defineModuleConfig, isTimeZone } from "@yesimbot/foundation";
import { z } from "zod/v4";

import { CLOCK_TIME } from "./heartbeat/gate.js";
import { MAX_TEMPERATURE } from "./models/config.js";
import { THINKING_LEVELS } from "./models/thinking.js";
import { DEFAULT_MEDIA_LIMITS, DEFAULT_RESOURCE_READ_TIMEOUT_MS } from "./resources/input.js";
import { SECRET_NAME } from "./secrets/index.js";
import { DEFAULT_TASK_LIMITS, MIN_TASK_MINUTES } from "./tasks/limits.js";
import { DEFAULT_BASH_TIMEOUT_SECONDS } from "./workspace/types.js";

const moduleConfig = defineModuleConfig(
  "yesimbot",
  z.looseObject({
    basePath: z.string().default("data/yesimbot").meta({ title: "数据存储目录（下次启动服务时生效）", widget: "path", group: "基础配置" }),
    chatModel: chatModel("默认对话模型").meta({ group: "基础配置" }),
    taskModels: z
      .array(z.string().meta({ optionsSource: "models.chat" }))
      .default([])
      .meta({ title: "子 Bot 可用的模型，按顺序以首个为默认；留空使用当前会话的有效模型", group: "基础配置" }),
    taskModelNotes: z
      .record(z.string(), z.string().max(TASK_MODEL_NOTE_MAX))
      .default({})
      .meta({ title: "子 Bot 模型的说明", widget: "table", group: "基础配置" }),
    auxiliaryModel: chatModel("所有非主对话用途的辅助模型；缺失或不可用时辅助任务失败，历史整理改用主模型，后台心跳改用子 Bot 的默认模型").meta({
      group: "基础配置",
    }),
    modelStream: z.boolean().default(true).meta({ title: "模型请求一律使用流式（含总结、识图等一次性请求）", group: "基础配置" }),
    visionModel: chatModel("图片理解使用的模型；选择即启用该模型的图片输入，可与默认对话模型相同；留空关闭独立识图").meta({ group: "基础配置" }),
    imageModel: z.string().optional().meta({ title: "图片生成模型；留空关闭生图工具", optionsSource: "models.image", group: "基础配置" }),
    imageEditModel: z.string().optional().meta({ title: "参考图生成与编辑模型；留空使用图片生成模型", optionsSource: "models.image", group: "基础配置" }),
    logLevel: z
      .union([
        z.literal(0).meta({ title: "None" }),
        z.literal(1).meta({ title: "Error" }),
        z.literal(2).meta({ title: "Info" }),
        z.literal(3).meta({ title: "Debug" }),
      ])
      .default(2)
      .meta({ title: "日志级别", group: "基础配置" }),
    timeZone: z
      .string()
      .default("")
      .refine((value) => !value || isTimeZone(value), { message: "没有这个时区" })
      .meta({ title: "时区（IANA 名称，如 Asia/Shanghai）；留空使用服务器的时区", group: "基础配置" }),
    allowedChannels: z
      .array(
        z.looseObject({
          platform: z.string().optional().meta({ title: "平台名称；* 匹配任意平台" }),
          channelId: z.string().optional().meta({ title: "频道 ID；* 匹配任意频道" }),
          isDirect: z.boolean().optional().meta({ title: "是否仅匹配私聊；留空则不限制" }),
          skipSensitiveCheck: z.boolean().optional().meta({ title: "允许写工具：群里也能改文件、用电脑、发邮件等" }),
        }),
      )
      .default([])
      .meta({ title: "允许接收消息的频道；默认拒绝全部频道", widget: "table", group: "基础配置" }),
    ownerAccounts: z
      .array(z.looseObject({ platform: z.string().min(1).meta({ title: "平台名称" }), userId: z.string().min(1).meta({ title: "账号" }) }))
      .default([])
      // Set on the 平台 page.
      .meta({ title: "主人账号：和这些账号的私聊等同网页对话", hidden: true, group: "基础配置" }),
    replyTriggers: z
      .looseObject({
        platforms: z.array(z.string()).default([]),
        rules: z.looseObject(Object.fromEntries(Object.entries(REPLY_TRIGGER_DEFAULTS).map(([key, value]) => [key, z.boolean().default(value)]))).prefault({}),
      })
      .prefault({})
      .meta({ title: "固定回复触发规则", group: "模型输入与资源读取" }),
    imageInput: z.boolean().default(true).meta({ title: "允许支持图片输入的模型直接接收当前消息图片，并通过 read 工具读取图片", group: "模型输入与资源读取" }),
    inboundImages: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(DEFAULT_MEDIA_LIMITS.images)
      .meta({ title: "单条消息图片上限；合并转发的聊天记录算一条，超出的图片标为数量超限", group: "模型输入与资源读取" }),
    inboundMediaMiB: z
      .number()
      .int()
      .min(1)
      .max(500)
      .default(DEFAULT_MEDIA_LIMITS.totalBytes / 1024 / 1024)
      .meta({ title: "单条消息附件总量", unit: "MiB", group: "模型输入与资源读取" }),
    videoInput: z.boolean().default(false).meta({
      title: "为当前默认对话模型启用 MP4 视频输入；请确认模型支持视频；原件最多 200 MiB，超过 50 MiB 时自动压缩并保留原件；默认关闭",
      group: "模型输入与资源读取",
    }),
    modelRetries: z.number().min(0).max(5).default(3).meta({
      title:
        "模型请求（对话和子 Bot 做事）遇到 HTTP 408、429、5xx、临时网络故障或响应中途断流时的最大重试次数；仅重试尚未提交的模型步骤，不重复执行已完成的工具",
      group: "模型输入与资源读取",
    }),
    maxSteps: z
      .number()
      .int()
      .min(1)
      .max(200)
      .default(100)
      .meta({ title: "单轮最多调用工具的步数；用完后让模型简短告诉对方做到哪里、还差什么，再结束本轮", group: "模型输入与资源读取" }),
    groupRelays: z
      .union([z.number().int().min(0).max(200), z.literal(null).meta({ title: "不限" })])
      .default(20)
      .meta({ title: "Bot 互相唤醒上限；网页群聊中主人每次发言后计数，0 表示不互相唤醒", group: "模型输入与资源读取" }),
    resourceReadTimeout: z
      .number()
      .min(1)
      .default(DEFAULT_RESOURCE_READ_TIMEOUT_MS / 1000)
      .meta({ title: "资源下载超时", unit: "秒", group: "模型输入与资源读取" }),
    pacing: z
      .looseObject({
        charactersPerSecond: z.number().min(1).default(8).meta({ title: "打字速度", unit: "字 / 秒" }),
        maxTotalDelayMs: z.number().min(1).default(10_000).meta({ title: "最长发送延迟", unit: "毫秒" }),
      })
      .prefault({})
      .meta({ title: "消息发送节奏" }),
    customInnerThought: z
      .boolean()
      .default(false)
      .meta({ title: "为 send_message 和 finish 提供 inner_thought 字段，记录不发送的简短行为判断（包括为什么不说话）；默认关闭" }),
    skillPaths: z
      .array(
        z.looseObject({
          path: z.string().meta({ title: "路径", widget: "path" }),
          conversations: z.array(z.string()).optional().meta({ title: "只在这些会话可用（留空为全部会话）", widget: "conversations" }),
        }),
      )
      .default([])
      .meta({ title: "技能文件或目录" }),
    characterCard: z.string().optional().meta({ title: "主 Bot 的角色卡", hidden: true }),
    secrets: z
      .array(
        z.looseObject({
          name: z.string().regex(SECRET_NAME).meta({ title: "名称" }),
          note: z.string().default("").meta({ title: "用途" }),
          value: z.string().min(1).meta({ title: "值", secret: true }),
        }),
      )
      .default([])
      .refine((items) => new Set(items.map((item) => item.name)).size === items.length, { message: "密钥名称不能重复" })
      .meta({ title: "密钥" }),
    tasks: z
      .looseObject({
        maxMinutes: z.number().int().min(MIN_TASK_MINUTES).default(DEFAULT_TASK_LIMITS.maxMinutes).meta({ title: "委派任务时限上限", unit: "分钟" }),
        scheduleMinutes: z.number().int().min(1).default(DEFAULT_TASK_LIMITS.scheduleMinutes).meta({ title: "静默定时任务时限", unit: "分钟" }),
        maxContinuations: z.number().int().min(1).default(DEFAULT_TASK_LIMITS.maxContinuations).meta({ title: "自动接续次数上限" }),
        maxRunning: z.number().int().min(1).default(DEFAULT_TASK_LIMITS.maxRunning).meta({ title: "同时运行任务上限" }),
        maxSubagents: z.number().int().min(1).default(DEFAULT_TASK_LIMITS.maxSubagents).meta({ title: "同时运行子代理上限" }),
        lookupSteps: z.number().int().min(1).default(DEFAULT_TASK_LIMITS.lookupSteps).meta({ title: "当场查证最多步数" }),
        lookupSeconds: z.number().int().min(10).default(DEFAULT_TASK_LIMITS.lookupSeconds).meta({ title: "当场查证最长时间", unit: "秒" }),
        outageMinutes: z.number().int().min(1).default(DEFAULT_TASK_LIMITS.outageMinutes).meta({ title: "模型故障时最长等待", unit: "分钟" }),
        codingSkipPermissions: z.boolean().default(DEFAULT_TASK_LIMITS.codingSkipPermissions).meta({ title: "Claude Code / Codex 会话免确认" }),
      })
      .prefault({})
      .meta({ title: "后台任务" }),
    schedules: z
      .looseObject({
        minCronIntervalMinutes: z.number().int().min(1).default(15).meta({ title: "周期任务最短间隔", unit: "分钟" }),
        maxEnabledSchedules: z.number().int().min(1).default(20).meta({ title: "每会话定时任务上限", unit: "个" }),
        thinkingLevel: backgroundThinking().default("").meta({ title: "后台定时任务的思考等级；留空跟随模型" }),
      })
      .prefault({})
      .meta({ title: "定时任务" }),
    heartbeat: z
      .looseObject({
        quietStart: z.string().regex(CLOCK_TIME).default("23:00").meta({ title: "免打扰开始；和结束相同表示没有免打扰" }),
        quietEnd: z.string().regex(CLOCK_TIME).default("08:00").meta({ title: "免打扰结束" }),
        dailyNotices: z.number().int().min(0).default(6).meta({ title: "每天最多主动说几次；0 表示只说紧急的", unit: "次" }),
        cooldownMinutes: z.number().int().min(0).default(60).meta({ title: "两次主动说话的最短间隔", unit: "分钟" }),
        thinkingLevel: backgroundThinking().default("low").meta({ title: "后台心跳的思考等级；留空跟随模型" }),
        temperature: z.number().min(0).max(MAX_TEMPERATURE).optional().meta({ title: "后台心跳的温度；留空跟随模型" }),
      })
      .prefault({})
      .meta({ title: "心跳" }),
    memory: z
      .looseObject({
        residentMaxChars: z.number().int().min(0).default(8000).meta({ title: "常驻记忆上限", unit: "字" }),
      })
      .prefault({})
      .meta({ title: "长期记忆" }),
    pins: z
      .looseObject({
        residentMaxChars: z.number().int().min(0).default(4000).meta({ title: "钉住清单上限", unit: "字" }),
        maxItems: z.number().int().min(1).default(100).meta({ title: "钉住清单条数", unit: "条" }),
      })
      .prefault({})
      .meta({ title: "钉住清单" }),
    workspace: z
      .looseObject({
        computer: z
          .looseObject({ deviceId: z.string().default("").meta({ title: "默认电脑" }) })
          .optional()
          .meta({ title: "绑定电脑" }),
        rendererUrl: z.string().optional().meta({ title: "渲染服务地址" }),
        bash: z
          .looseObject({
            mounts: z
              .array(
                z.looseObject({
                  source: z.string().min(1).meta({ title: "宿主机目录" }),
                  target: z.string().min(1).meta({ title: "沙盒内目录" }),
                  mode: z
                    .union([z.literal("rw").meta({ title: "读写" }), z.literal("ro").meta({ title: "只读" }), z.literal("overlay").meta({ title: "临时写入" })])
                    .meta({ title: "访问方式" }),
                }),
              )
              .default([])
              .meta({ title: "沙箱挂载", widget: "table" }),
            enableNetwork: z.boolean().default(false).meta({ title: "网络访问" }),
            // Python/JavaScript run in just-bash's wasm worker, loaded from its ESM bundle (its CJS bundle breaks `import.meta`).
            enablePython: z.boolean().default(false).meta({ title: "Python 执行" }),
            enableJavascript: z.boolean().default(false).meta({ title: "JavaScript 执行" }),
            timeoutSeconds: z.number().min(1).default(DEFAULT_BASH_TIMEOUT_SECONDS).meta({ title: "单条命令时限", unit: "秒" }),
          })
          .prefault({})
          .meta({ title: "Bash 沙箱" }),
      })
      .prefault({})
      .meta({ title: "工作区" }),
    session: z
      .looseObject({
        archive: z
          .looseObject({
            maxKB: z
              .number()
              .min(0)
              .default(5 * 1024)
              .meta({ title: "单个会话文件归档上限（KB）；0 = 禁用" }),
          })
          .prefault({})
          .meta({ title: "自动归档" }),
        magicContext: z
          .looseObject({
            // The minimums equal MIN_CONTEXT_TRIGGER_TOKENS (runtimes/context-policy.ts); a test keeps them equal.
            idleTriggerTokens: z.number().int().min(8000).optional().meta({
              title: "闲时整理的长度（Token）；主 bot 实际输入达到它时，等它这一轮结束再整理，运行中不改动上下文，整理目标为它的 80%；留空为 100000",
            }),
            triggerTokens: z.number().int().min(8000).optional().meta({
              title:
                "运行时整理的长度（Token）；主 bot 实际输入达到它时运行中也整理，整理目标同上；这是上下文的唯一上限，与模型的上下文窗口无关；留空为 250000",
            }),
            keptToolResults: z.number().int().min(0).optional().meta({ title: "整理时保留原样的最近工具结果（条）；留空为 10" }),
            summaryPercent: z.number().int().min(0).max(50).optional().meta({ title: "全部摘要最多占整理目标的比例（%）；留空为 20" }),
            recentPercent: z.number().int().min(0).max(50).optional().meta({ title: "最近对话保留原文的比例（%）；占整理目标，留空为 20" }),
          })
          .prefault({})
          .meta({ title: "Magic Context" }),
        // Every background bot's session, by its model's window (user, 2026-12-08: configurable, with defaults).
        backgroundCompaction: z
          .looseObject({
            reserveTokens: z.number().int().min(1).optional().meta({ title: "压缩预留空间（Token）；留空为 32768" }),
            recentPercent: z.number().int().min(0).max(100).optional().meta({ title: "压缩后保留近期消息（%）；占模型窗口，留空为 25" }),
            idleMinutes: z.number().int().min(0).optional().meta({ title: "闲置压缩时间（分钟）；0 不压缩，留空为 60" }),
            idlePercent: z.number().int().min(0).max(100).optional().meta({ title: "闲置压缩起点（%）；占模型窗口，留空为 50" }),
            lessonsMergeChars: z.number().int().min(0).optional().meta({ title: "经验合并阈值（字）；0 不合并，留空为 12000" }),
          })
          .prefault({})
          .meta({ title: "后台 bot 压缩" }),
      })
      .prefault({})
      .meta({ title: "会话管理" }),
  }),
);

export type Config = z.output<typeof moduleConfig.schema>;

/** A row of `allowedChannels`; a row missing `platform` or `channelId` matches nothing. */
export type ChannelAllowRule = Config["allowedChannels"][number];

export type PacingConfig = Config["pacing"];

export type TasksConfig = Config["tasks"];

/** Actual main-model input that starts summaries: `idleTriggerTokens` once a turn ends (unset 100000), `triggerTokens` while it runs (unset 250000). */
export type MagicContextConfig = Config["session"]["magicContext"];

function chatModel(title: string) {
  return z.string().optional().meta({ title, optionsSource: "models.chat" });
}

/** How much a kind of background work thinks before it answers; empty leaves it to the model's own setting. */
function backgroundThinking() {
  return z.enum(["", ...THINKING_LEVELS]);
}

export { moduleConfig };
