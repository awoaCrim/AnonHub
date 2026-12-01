import type { AgentTool } from "@yesimbot/agent-runtime";
import { contentHash, type ToolFailure } from "@yesimbot/foundation";
import {
  hasCompletedImageRead,
  parseReply,
  partView,
  type Part,
  RESOURCE_MAX_BYTES,
  withAbortSignal,
  type AssetStore,
  type ChannelContext,
} from "koishi-plugin-yesimbot/kernel";
import { z } from "zod/v4";

import { stickerFailure, errorCode } from "./errors.js";
import { detectImageMediaType } from "./files.js";
import type { StickerStore } from "./store.js";
import { channelKeyFor, DESCRIPTION_MAX_LENGTH, normalizeCategory, normalizeDescription, scopeKeyFor, type StickerConfig } from "./types.js";

const stickerIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
const descriptionSchema = z.string().min(1).max(DESCRIPTION_MAX_LENGTH);

const manageSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("describe"), sticker_id: stickerIdSchema, description: descriptionSchema }).strict(),
  z.object({ action: z.literal("move"), sticker_id: stickerIdSchema, category: z.string().min(1) }).strict(),
  z.object({ action: z.enum(["disable", "enable", "delete"]), sticker_id: stickerIdSchema }).strict(),
  z.object({ action: z.enum(["rename_category", "merge_category"]), source_category: z.string().min(1), category: z.string().min(1) }).strict(),
]);

const stealSchema = z
  .object({
    asset_id: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .describe("当前聊天完整 32 位 asset id"),
    category: z.string().min(1).describe("根据实际画面选择的具体分类，非未分类"),
    description: descriptionSchema.describe("一句话：画面、情绪、适合的场合，不超过 60 字"),
  })
  .strict();

const searchSchema = z
  .object({
    query: z.string().max(200).optional().describe("一句话，想表达的情绪或场合"),
    category: z.string().optional().describe("已有分类的完整名称，精确匹配"),
    disabled: z.boolean().optional().describe("true 只列已停用的"),
    limit: z.number().int().min(1).max(30).optional().describe("返回数量上限，默认 10"),
  })
  .strict();

type ToolResult = { ok: true; message: string; [key: string]: unknown } | ToolFailure;

export interface StickerToolsOptions {
  store: StickerStore;
  assets: AssetStore;
  scope: ChannelContext;
  config: StickerConfig;
  readonly captureTurn?: (turnId: string) => () => boolean;
}

export function createStickerTools(options: StickerToolsOptions): AgentTool[] {
  const { store, assets, scope, config } = options;
  const scopeKey = scopeKeyFor(scope, config);
  const channelKey = channelKeyFor(scope);

  const stealTool: AgentTool<z.infer<typeof stealSchema>, ToolResult> = {
    name: "sticker_steal",
    description: [
      "收藏当前聊天（含历史）中已经实际看过的一张图片；不占发送额度。",
      "asset_id 只传消息资源的完整 32 位十六进制 id，不接受 URI/路径，不要猜测。",
      "先完成同一 asset 的 read 原生图片或成功非空 read/describe_image 视觉描述；只有链接、元数据或旧原生结果已清理时必须重读。",
      "category 必填：根据画面选择已有或新的具体分类，不可为空或“未分类”。",
      "description 必填：你已经看过图，用一句话写下画面、情绪和适合的场合（不超过 60 字），之后按意思搜索靠它。",
      "重复内容返回已有真实 ID/分类，不会改类；已有记录还没有描述时，补上这一句。",
    ].join("\n"),
    inputSchema: stealSchema,
    execute: async (input, execution) => {
      const allowed = options.captureTurn?.(execution.turnId) ?? (() => true);
      if (!allowed()) return stickerFailure("sticker_capability_retired");
      if (execution.abortSignal?.aborted) return stickerFailure("request_aborted");
      const value = input as Record<string, unknown> | null;
      if (!value || typeof value !== "object" || Object.keys(value).some((key) => !["asset_id", "category", "description"].includes(key)))
        return stickerFailure("input_invalid");
      const id = value.asset_id;
      if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) return stickerFailure("sticker_asset_id_invalid");
      const classified = typeof value.category === "string" ? normalizeCategory(value.category) : "";
      if (!classified || classified === "未分类") return stickerFailure("sticker_classification_required");
      const description = typeof value.description === "string" ? normalizeDescription(value.description) : "";
      if (!description) return stickerFailure("sticker_description_invalid");
      let bytes: Uint8Array;
      try {
        bytes = await withAbortSignal(assets.get(id), execution.abortSignal);
      } catch {
        return stickerFailure(execution.abortSignal?.aborted ? "request_aborted" : "sticker_asset_not_found");
      }
      if (!allowed()) return stickerFailure("sticker_capability_retired");
      if (bytes.byteLength > RESOURCE_MAX_BYTES) return stickerFailure("sticker_too_large");
      const mediaType = detectImageMediaType(bytes);
      if (!mediaType) return stickerFailure("sticker_image_unsupported");
      if (contentHash(bytes).slice(0, 32) !== id) return stickerFailure("sticker_asset_mismatch");
      if (!hasCompletedImageRead(execution.messages, { uri: `asset://${id}`, bytes, mediaType })) return stickerFailure("sticker_image_read_required");
      try {
        // Duplicate detection and commit share the guarded queue; a duplicate is never moved.
        const saved = await store.save(
          { scopeKey, bytes, mediaType, category: classified, description, source: { kind: "steal", platform: scope.platform, channelId: scope.channelId } },
          { signal: execution.abortSignal, stillAllowed: allowed },
        );
        const actual = { status: saved.status, id: saved.sticker.id, category: saved.sticker.category, description: saved.sticker.description };
        if (!normalizeCategory(saved.sticker.category) || normalizeCategory(saved.sticker.category) === "未分类")
          return { ...actual, ...stickerFailure("sticker_classification_required", "done") };
        return {
          ...actual,
          ok: true,
          message: saved.status === "duplicate" ? `表情包已存在于分类：${saved.sticker.category}` : `已收藏到分类：${saved.sticker.category}`,
        };
      } catch {
        return execution.abortSignal?.aborted
          ? stickerFailure("request_aborted", "unknown")
          : !allowed()
            ? stickerFailure("sticker_capability_retired", "unknown")
            : stickerFailure("sticker_collection_failed", "unknown");
      }
    },
  };

  const searchTool: AgentTool<z.infer<typeof searchSchema>, ToolResult> = {
    name: "sticker_search",
    description: [
      "按意思找表情包：query 写一句话，说想表达的情绪或场合（例如「无语又想笑」「表示感谢」），在描述和分类名里匹配，返回带描述的候选，不必逐张预览。",
      "排序：相关度优先；最近在本会话发过的（recentlyUsed 为 true，发不出去）和总共用得多的排在后面。",
      "category 限定分类（完整名称）；disabled=true 只列已停用的，可用 sticker-library 技能里的 sticker_manage 重新启用。",
      "不带任何参数时返回分类及每类数量。",
      "描述只是文字记录，不代表你已经看过画面；拿不准时用 sticker_preview 看实际画面。返回的 id 直接用于 send_message 的 sticker 单元，不要拼成 artifact:// 等资源 URI。",
    ].join("\n"),
    inputSchema: searchSchema,
    execute: async (input) => {
      if (input.query === undefined && input.category === undefined && input.disabled === undefined && input.limit === undefined) {
        const categories = await store.listCategories(scopeKey);
        return { ok: true, categories, message: categories.length ? "已返回分类列表" : "暂无分类" };
      }
      const stickers = await store.search(scopeKey, { ...input, recent: new Set(await store.recentSends(channelKey)) });
      return {
        ok: true,
        stickers: stickers.map((sticker) => ({
          id: sticker.id,
          category: sticker.category,
          description: sticker.description,
          recentlyUsed: sticker.recentlyUsed,
          usageCount: sticker.usageCount,
        })),
        message: stickers.length ? "已返回候选；描述不代表画面，拿不准可用 sticker_preview 查看" : "没有匹配的表情包，换个说法，或不带 query 按分类看看",
      };
    },
  };

  const manageTool: AgentTool<z.infer<typeof manageSchema>, ToolResult> = {
    name: "sticker_manage",
    description: [
      "整理当前可见库，按需要做，不必每次对话都整理：",
      "describe 改一张的描述（一句话：画面、情绪、适合的场合，不超过 60 字）；move 改一张的分类；",
      "disable / enable 停用或重新启用一张（停用后不再出现在搜索和发送里，但保留）；",
      "delete 删除一张（进回收站，不再出现在搜索和发送里，管理员可在控制台恢复）；",
      "rename_category 分类改名；merge_category 把一个分类并入另一个。",
      "只做单张或整类改名/合并，不要循环单张删除模拟批量清理。分类通过记录创建，修改后重新查询可获取当前状态。",
    ].join("\n"),
    inputSchema: manageSchema,
    execute: async (raw, execution) => {
      const allowed = options.captureTurn?.(execution.turnId) ?? (() => true);
      if (!allowed()) return stickerFailure("sticker_capability_retired");
      if (execution.abortSignal?.aborted) return stickerFailure("request_aborted");
      const parsed = manageSchema.safeParse(raw);
      if (!parsed.success) return stickerFailure(parsed.error.issues.some((issue) => issue.path[0] === "sticker_id") ? "sticker_id_invalid" : "input_invalid");
      const input = parsed.data;
      const category = "category" in input ? normalizeCategory(input.category) : undefined;
      if (category !== undefined && (!category || category === "未分类")) return stickerFailure("sticker_classification_required");
      const guard = { signal: execution.abortSignal, stillAllowed: allowed };
      try {
        switch (input.action) {
          case "describe": {
            const description = normalizeDescription(input.description);
            if (!description) return stickerFailure("sticker_description_invalid");
            await store.setDescription(scopeKey, input.sticker_id, description, guard);
            return { ok: true, id: input.sticker_id, description, message: "已更新描述" };
          }
          case "move": {
            const affected = await store.moveSticker(scopeKey, input.sticker_id, category!, guard);
            return { ok: true, id: input.sticker_id, category, affected, message: `已移动到分类：${category}` };
          }
          case "disable":
          case "enable":
            await store.setDisabled(scopeKey, input.sticker_id, input.action === "disable", guard);
            return { ok: true, id: input.sticker_id, message: input.action === "disable" ? "已停用，不再出现在搜索和发送里" : "已重新启用" };
          case "delete":
            await store.trash(scopeKey, input.sticker_id, guard);
            return { ok: true, id: input.sticker_id, message: "已删除，放进回收站" };
          default: {
            if (input.source_category === category) return stickerFailure("sticker_category_unchanged");
            const affected =
              input.action === "rename_category"
                ? await store.renameCategory(scopeKey, input.source_category, category!, guard)
                : await store.mergeCategories(scopeKey, input.source_category, category!, guard);
            return affected
              ? { ok: true, sourceCategory: input.source_category, category, affected, message: "已更新分类，当前查询已生效" }
              : stickerFailure("sticker_category_not_found");
          }
        }
      } catch (cause) {
        if (execution.abortSignal?.aborted) return stickerFailure("request_aborted", "unknown");
        if (!allowed()) return stickerFailure("sticker_capability_retired", "unknown");
        return errorCode(cause) === "sticker_not_found" ? stickerFailure("sticker_not_found") : stickerFailure("sticker_management_failed", "unknown");
      }
    },
  };

  return [stealTool, manageTool, searchTool];
}

/**
 * Delivery-boundary guard for `send_message`.
 *
 * A bare `<sticker/>` element in message text would be turned into bytes without the exact-record admission or
 * the per-turn quota; stickers go out only as sticker parts. This returns a block reason for exactly that case
 * and never inspects unrelated payloads.
 */
export function stickerSendMessageBlockReason(input: unknown): string | undefined {
  const value = input as { messages?: unknown; verbatim?: unknown; parts?: unknown; mode?: unknown } | null;
  if (!value || value.mode === "raw") return undefined;
  const texts = [
    ...(Array.isArray(value.messages) ? value.messages : []),
    ...(Array.isArray(value.verbatim) ? value.verbatim : []),
    ...(Array.isArray(value.parts) ? value.parts.flatMap((part) => (part?.kind === "text" ? [part.text] : [])) : []),
  ];
  const restricted = (part: Part): boolean => {
    const element = partView(part);
    return element.type === "sticker" || element.children.some(restricted);
  };
  return texts.some((message) => typeof message === "string" && parseReply(message).some((segment) => segment.some(restricted)))
    ? "sticker_send_required"
    : undefined;
}
