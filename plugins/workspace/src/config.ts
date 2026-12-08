import { defineModuleConfig } from "@yesimbot/foundation";
import { z } from "zod/v4";

export const DEFAULT_BASH_TIMEOUT_SECONDS = 30;

export const DEFAULT_DESKTOP_TIMEOUT_SECONDS = 180;

// Connections are configured here; platform/context capability declarations decide tool eligibility.
const computer = z
  .looseObject({
    deviceId: z.string().default("").meta({ title: "默认电脑", description: "已绑定设备 ID；留空使用内置沙箱。" }),
    desktopModel: z.string().optional().meta({ title: "视觉操作模型", optionsSource: "models.chat" }),
    desktopTimeoutSeconds: z.number().min(1).default(DEFAULT_DESKTOP_TIMEOUT_SECONDS).meta({ title: "桌面操作任务时限", unit: "秒" }),
  })
  .optional()
  .meta({ title: "绑定电脑", description: "选择已绑定的设备；命令和桌面操作拥有该设备登录用户的权限。" });

const moduleConfig = defineModuleConfig(
  "yesimbot-workspace",
  z.looseObject({
    storage: z
      .looseObject({
        kind: z.enum(["conversation", "shared", "device"]).default("conversation"),
        deviceId: z.string().optional().meta({ title: "文件设备 ID" }),
        spaceId: z.string().optional().meta({ title: "共享空间 ID" }),
        path: z.string().optional().meta({ title: "共享空间存储路径", widget: "path" }),
      })
      .prefault({})
      .meta({ title: "文件空间", description: "会话空间相互隔离；共享空间须明确指定，不能自动读取私聊文件。" }),
    computer,
    htmlRendererUrl: z.string().optional().meta({ title: "HTML 渲染服务地址" }),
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
        // Python/JavaScript run in just-bash's wasm worker; the workspace loads just-bash's ESM bundle on purpose
        // (its CJS bundle has esbuild turn `import.meta` into {} and the worker path fails with "Invalid URL").
        enablePython: z.boolean().default(false).meta({ title: "Python 执行" }),
        enableJavascript: z.boolean().default(false).meta({ title: "JavaScript 执行" }),
        timeoutSeconds: z.number().min(1).default(DEFAULT_BASH_TIMEOUT_SECONDS).meta({ title: "单条命令时限", unit: "秒" }),
      })
      .prefault({})
      .meta({ title: "Bash 沙箱" }),
  }),
);

export type Config = z.output<typeof moduleConfig.schema>;

export { moduleConfig };
