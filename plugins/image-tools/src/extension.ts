import { EphemeralImageProjectionStore } from "@yesimbot/agent-runtime";
import { errorFields, logger, parseConfig } from "@yesimbot/foundation";
import { type CoreService, defineExtension, protectPluginTools, type ImageModelAdapter, type SkillfulPlugin } from "koishi-plugin-yesimbot/kernel";

import { moduleConfig } from "./config.js";
import { createEditImageTool } from "./image-edit.js";
import { createGenerateImageTool } from "./image-generation.js";
import { IMAGE_OUTPUT_LIMIT, ImageOutputBudget } from "./image-output.js";

/** Image generation and editing tools for chats; the Images models come from the model purposes. */
export const extension = defineExtension({
  moduleConfig,
  parse: (raw) => parseConfig(moduleConfig, raw ?? {}),
  start: (ctx) => registerTools(ctx.core, ctx.config.requestTimeoutSeconds * 1000),
});

const log = logger("yesimbot.image-tools");

/** Drawing comes up now and then: the tools come with this skill. */
const DRAW_SKILL = {
  name: "draw",
  description: "画图和改图：按描述生成新图片，或在已有图片上修改（换背景、加字、改风格等）。用户要画、生成或修改图片时读它。",
  instructions: `# 画图

- 全新创作用 generate_image，修改已有图片用 edit_image；两者每轮合计最多出 ${IMAGE_OUTPUT_LIMIT} 张。
- 具体人物、角色或商品要有核对过的参考图：先用频道里已有的图，没有就用图片搜索找，用 import_image_reference 导入并核对后再生成。私人或自定义对象缺图时请用户提供。
- 生成或修改后先看结果，符合要求再用 send_message 发出；局部问题用 edit_image 修，构图或概念错了再重新生成。`,
  // import_image_reference is the search service's, and used only to draw: it waits here too.
  tools: ["generate_image", "edit_image", "import_image_reference"],
};

function registerTools(core: CoreService, timeoutMs: number): () => void {
  const disposeAgentPlugin = core.agent.use({
    id: "yesimbot-image-tools",
    async setup(scope, _bot, runtime) {
      // Read for each runtime: the model purposes change while Core runs.
      const modelId = core.config.imageModel?.trim();
      if (!modelId) return null;
      const editModelId = core.config.imageEditModel?.trim() || modelId;
      let generation: ImageModelAdapter;
      let editing: ImageModelAdapter;
      try {
        generation = core.model.resolveImage(modelId);
        editing = editModelId === modelId ? generation : core.model.resolveImage(editModelId);
      } catch (cause) {
        // An unavailable Images connection must not break ordinary chat or use a chat fallback.
        log.warn("image_tools.model_unavailable", { model: modelId, editModel: editModelId, ...errorFields(cause) });
        return null;
      }
      const resources = await core.resource.get(scope);
      const imageProjection = runtime?.imageProjection ?? new EphemeralImageProjectionStore();
      const budget = new ImageOutputBudget();
      const logFailure = (detail: string) => log.warn("image_tools.request_failed", { detail });
      return protectPluginTools(
        {
          name: "image-tools",
          skills: [DRAW_SKILL],
          tools: () => [
            createGenerateImageTool({
              imageModel: generation.model,
              modelId,
              referenceModelId: editModelId,
              edit: editing.edit,
              timeoutMs,
              resources,
              imageProjection,
              budget,
              logFailure,
            }),
            createEditImageTool({
              modelId: editModelId,
              edit: editing.edit,
              timeoutMs,
              resources,
              imageProjection,
              budget,
              logFailure,
            }),
          ],
          onTurnFinish: (_result, context) => {
            budget.clearTurn(context.turnId);
            imageProjection.clearTurn(context.turnId);
          },
          stop: () => {
            budget.clearAll();
            imageProjection.clearAll();
          },
        } satisfies SkillfulPlugin,
        await core.identity.conversation({ ...scope, selfId: scope.selfId ?? _bot.selfId }),
        moduleConfig.id,
      );
    },
  });

  return disposeAgentPlugin;
}
