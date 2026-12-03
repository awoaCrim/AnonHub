import type { AgentTool } from "@yesimbot/agent-runtime";
import { z } from "zod/v4";

import { GROUP_LIMITS, groupFields, type BotGroups } from "./bot-groups.js";
import type { Host } from "./host.js";
import type { InstanceToolFactory } from "./instance-work.js";
import type { BotGroup } from "./shared/agents.js";

/** Fixed group failures a tool may name. */
export const GROUP_ERRORS = ["group_not_found", "group_limit"] as const;

/** The web chat's groups of bots, as the account holder sees and changes them there. */
export function createGroupTools(ctx: Host, tool: InstanceToolFactory, groups: BotGroups): AgentTool[] {
  /** Every bot a group can have: the main bot is in none, and hands its work over directly. */
  const bots = async () => {
    const { characters, agents } = ctx.yesimbot.tasks;
    const others = ((await characters?.list()) ?? []).filter((bot) => bot.id !== characters?.main);
    return [...others, ...(await agents.list())].map((bot) => bot.name);
  };
  return [
    tool(
      "instance_groups",
      "查看网页对话里由 bot 组成的群聊（不是 QQ、微信的群）：编号、名称和成员。主人在群里用 @ 直接给成员派活，成员在群里回报。你不在群里；你用 task_create 派的活只在你和那个 bot 之间，不会出现在群里。",
      false,
      {},
      async () => ({ groups: (await groups.list()).map(shown) }),
    ),
    tool(
      "instance_group_write",
      "创建、修改或删除网页对话里由 bot 组成的群聊。action=create 需要 title 和 members（bot 的名字）；action=update 需要 id，title 和 members 只写要改的，members 是改后的完整名单；action=remove 需要 id，群、群里的记录和群的定时任务一起删除，不能恢复，成员 bot 和它们的任务不受影响。",
      true,
      {
        action: z.enum(["create", "update", "remove"]),
        id: z.string().max(36).optional(),
        title: z.string().max(GROUP_LIMITS.title).optional(),
        members: z.array(z.string().max(40)).max(GROUP_LIMITS.members).optional(),
      },
      async (value, authorize) => {
        const { action, id } = value;
        const fields = groupFields(value.title, value.members);
        const valid =
          action === "create"
            ? id === undefined && fields?.title !== undefined && fields.members !== undefined
            : (action === "update" || action === "remove") && typeof id === "string";
        if (!fields || !valid) throw Error("invalid_instance_request");
        const current = action === "create" ? undefined : (await groups.list()).find((group) => group.id === id);
        if (action !== "create" && !current) throw Error("group_not_found");
        if (action === "remove") {
          authorize();
          return { removed: await groups.remove(current!.id) };
        }
        if (fields.members) {
          const known = await bots();
          // A member whose bot was removed since may stay. The refusal names the bots there are, so the next call can pick.
          const unknown = fields.members.filter((name) => !known.includes(name) && !current?.members.includes(name));
          if (unknown.length) return { error: "group_member_unknown", unknown, bots: known };
        }
        authorize();
        const group = current ? await groups.update(current.id, fields) : await groups.create({ title: fields.title!, members: fields.members! });
        if (!group) throw Error(current ? "group_not_found" : "group_limit");
        return shown(group);
      },
    ),
  ];
}

function shown({ id, title, members }: BotGroup) {
  return { id, title, members };
}
