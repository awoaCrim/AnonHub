import type { AgentTool } from "@yesimbot/agent-runtime";
import { AppError, formatForModel, type Clock } from "@yesimbot/foundation";
import { z } from "zod/v4";

import { PIN_ERRORS } from "./errors.js";
import { SHORT_ID_LENGTH, type PinStore } from "./store.js";

const PIN_SCHEMA = z
  .strictObject({
    id: z.string().describe("清单里那一条的 id，改它或划掉它时填").optional(),
    kind: z.enum(["todo", "rule"]).describe("todo（默认）是还没完的事或当前目标；rule 是对方刚定下或纠正、接下来都要照办的口径").optional(),
    what: z.string().trim().min(1).max(500).describe("是什么事；口径写全适用的前提和例外").optional(),
    state: z.string().trim().max(1000).describe("做到哪一步，在等什么").optional(),
    done: z.boolean().describe("true 表示做完了或不再成立，从清单里划掉").optional(),
  })
  .refine((input) => input.id !== undefined || input.what !== undefined || (input.kind === undefined && input.state === undefined && !input.done), {
    message: "没有 id 时要写 what",
  });

/** The bot's own list of what must not slip out of sight, up to `maxItems`. */
export function createPinTool(store: PinStore, channel: string, clock: Clock, maxItems: number): AgentTool<z.infer<typeof PIN_SCHEMA>> {
  return {
    name: "pin",
    description:
      "本会话的清单，每一步都在你眼前，对话被整理成摘要也不会丢；心跳照着它继续做事。接下的事这一轮做不完，或对方纠正了做法、定了口径，就记一条。写 what 加一条，带 id 改，done=true 划掉，不带参数列出全部。到点要做的用 schedule_create，长期有用的理解用 remember。",
    inputSchema: PIN_SCHEMA,
    execute: async ({ id, kind, what, state, done }) => {
      if (id === undefined) {
        if (what !== undefined) {
          if (store.count(channel) >= maxItems) throw new AppError(PIN_ERRORS.pin_full, { effect: "none" });
          store.add(channel, { kind: kind ?? "todo", what, state: state ?? "" });
        }
      } else if (done) store.remove(channel, id);
      else store.change(channel, id, { kind, what, state });
      return {
        items: store.list(channel).map((item) => ({
          id: item.id.slice(0, SHORT_ID_LENGTH),
          kind: item.kind,
          what: item.what,
          state: item.state,
          updatedAt: formatForModel(item.updatedAt, clock),
        })),
      };
    },
  };
}
