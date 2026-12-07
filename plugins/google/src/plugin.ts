import { protectPluginTools, type SkillfulPlugin } from "koishi-plugin-yesimbot/kernel";

import type { GoogleManager } from "./connector.js";
import { createGoogleTools, type SaveFile } from "./tools.js";

export const GOOGLE_PLUGIN_ID = "yesimbot-google";

const GOOGLE_SKILL = {
  name: "google",
  description: "读写已连接的 Google 账号：Gmail 查信、读信、写草稿、发信、整理标签，日历查看和增改日程、邀请参会者，网盘查找、读取和修改文件。",
  instructions: `# Google

Google 工具使用当前账号在设置中授权的连接。只有一个可用连接时省略 accountId；有多个时调用会被拒绝并列出可选连接。

- 发送邮件、邀请参会者、删除和修改文件，须依据用户的明确要求。
- google_result_unknown 表示结果不确定：先查询实际状态，不要自动重复写入。`,
};

/** The Google tools for one conversation, filtered by what the conversation may use; they come with the google skill. */
export function googlePlugin(manager: GoogleManager, conversation: Parameters<typeof protectPluginTools>[1], save?: SaveFile): SkillfulPlugin {
  const tools = createGoogleTools(manager, save);
  const skills = [{ ...GOOGLE_SKILL, tools: tools.map((tool) => tool.name) }];
  return protectPluginTools({ name: "google", tools, skills }, conversation, GOOGLE_PLUGIN_ID);
}
