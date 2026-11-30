import { createAssistantMessage, createToolMessage } from "@yesimbot/agent-runtime";
import { GifReader } from "omggif";
import { describe, expect, it, vi } from "vitest";

import { stickerFailure } from "../src/errors.js";
import { stickerSendMessageBlockReason } from "../src/tools.js";
import { createDeps, pngBytes, stickerId } from "./preview-fixtures.js";

async function send(deps: ReturnType<typeof createDeps>, input = { sticker_id: stickerId }) {
  return deps.execute(deps.tool("sticker_send"), input);
}

describe("sticker agent tools", () => {
  it("creates collection and management next to the library tools; the tool policy picks per conversation", () => {
    const deps = createDeps();
    expect(deps.tools.map((t) => t.name).filter((name) => name !== "sticker_send")).toEqual(["sticker_steal", "sticker_manage", "sticker_search"]);
  });

  it("keeps discovery and delivery mechanics without preference or snapshot coaching", () => {
    const deps = createDeps({ enableManage: true });
    expect(deps.tool("sticker_search").description).toContain("分类");
    expect(deps.tool("sticker_search").description).toContain("数量");
    expect(deps.tool("sticker_search").description).not.toContain("用于选择");
    expect(deps.tool("sticker_manage").description).not.toContain("快照");
  });

  it("searches by meaning and says the description is not the picture", () => {
    const deps = createDeps();
    expect(deps.tool("sticker_search").description).toContain("按意思找");
    expect(deps.tool("sticker_search").description).toContain("recentlyUsed");
    expect(deps.tool("sticker_search").description).toContain("不代表你已经看过");
    expect(deps.tool("sticker_manage").description).toContain("describe");
    expect(deps.tool("sticker_manage").description).toContain("回收站");
    expect(deps.tool("sticker_steal").description).toContain("description 必填");
  });

  it.each([{}, { category: "meme" }])("rejects missing exact IDs %j", async (input) => {
    const deps = createDeps();
    await deps.execute(deps.tool("sticker_search"), {});
    expect(await deps.execute(deps.tool("sticker_send"), input)).toEqual(stickerFailure("sticker_id_invalid"));
    expect(deps.sender.sendWithProof).not.toHaveBeenCalled();
    expect(deps.store.random).not.toHaveBeenCalled();
  });

  it("sends exactly the viewed target and records usage", async () => {
    const deps = createDeps();
    expect(await deps.view({ category: "meme" })).toMatchObject({ ok: true, id: stickerId });
    expect(deps.store.random).toHaveBeenCalledWith("global", "meme");
    expect(deps.store.markUsed).not.toHaveBeenCalled();
    expect(await send(deps)).toMatchObject({ ok: true, id: stickerId });
    expect(deps.sender.sendWithProof).toHaveBeenCalledWith({ bytes: expect.any(Uint8Array), mediaType: "image/gif" });
    expect(deps.store.markUsed).toHaveBeenCalledWith("global", stickerId);
    expect(deps.store.random).toHaveBeenCalledOnce();
    deps.projection.clearAll();
  });

  it("rejects inconsistent target bytes without treating another preview as permission", async () => {
    const deps = createDeps();
    await deps.view();
    expect(await send(deps, { sticker_id: "b".repeat(64) })).toMatchObject({ error: { code: "sticker_preview_stale" } });
    deps.store.readBytes.mockResolvedValueOnce(new Uint8Array([1, 2, 3]));
    expect(await send(deps)).toMatchObject({ error: { code: "sticker_preview_stale" } });
    expect(deps.sender.sendWithProof).not.toHaveBeenCalled();
    expect(await send(deps)).toMatchObject({ ok: true });
    deps.projection.clearAll();
  });

  it("blocks concurrent sends before sender is awaited", async () => {
    const deps = createDeps();
    await deps.view();
    const results = await Promise.all([send(deps), send(deps)]);
    expect(results).toEqual(expect.arrayContaining([expect.objectContaining({ ok: true }), stickerFailure("sticker_send_limit_reached")]));
    expect(deps.sender.sendWithProof).toHaveBeenCalledOnce();
    expect(deps.store.markUsed).toHaveBeenCalledOnce();
    deps.projection.clearAll();
  });

  it("never retries ambiguous delivery", async () => {
    const deps = createDeps();
    await deps.view();
    deps.sender.sendWithProof.mockRejectedValueOnce(new Error("transport failed"));
    expect(await send(deps)).toEqual(stickerFailure("sticker_delivery_uncertain", "unknown"));
    expect(await send(deps)).toMatchObject({ error: { code: "sticker_send_limit_reached" } });
    expect(deps.sender.sendWithProof).toHaveBeenCalledOnce();
    expect(deps.store.markUsed).not.toHaveBeenCalled();
    deps.projection.clearAll();
  });

  it("reports delivery honestly when usage accounting fails", async () => {
    const deps = createDeps();
    await deps.view();
    deps.store.markUsed.mockRejectedValueOnce(new Error("db failed"));
    expect(await send(deps)).toMatchObject({ ok: true, warning: "sticker_usage_update_failed" });
    expect(await send(deps)).toMatchObject({ error: { code: "sticker_send_limit_reached" } });
    deps.projection.clearAll();
  });

  it("allows another exact-ID send in a later turn without a new view", async () => {
    const deps = createDeps();
    await deps.view();
    await send(deps);
    deps.gate.clearTurn("turn-1");
    deps.slot.clearTurn("turn-1");

    expect(await deps.execute(deps.tool("sticker_send"), { sticker_id: stickerId }, "turn-2")).toMatchObject({ ok: true });
    deps.projection.clearAll();
  });

  it("does not send when abort arrives during byte lookup", async () => {
    const deps = createDeps();
    await deps.view();
    const controller = new AbortController();
    deps.store.readBytes.mockImplementationOnce(async () => {
      controller.abort();
      return pngBytes;
    });
    expect(await deps.execute(deps.tool("sticker_send"), { sticker_id: stickerId }, "turn-1", controller.signal)).toMatchObject({
      error: { code: "request_aborted" },
    });
    expect(deps.sender.sendWithProof).not.toHaveBeenCalled();
    deps.projection.clearAll();
  });

  it("releases preflight failures but not delivery attempts", async () => {
    const deps = createDeps();
    await deps.view();
    deps.store.get.mockResolvedValueOnce(null);
    expect(await send(deps)).toMatchObject({ error: { code: "sticker_not_found" } });
    deps.store.readBytes.mockRejectedValueOnce(new Error("missing"));
    expect(await send(deps)).toMatchObject({ ok: false });
    expect(await send(deps)).toMatchObject({ ok: true });
    deps.projection.clearAll();
  });

  it("still converts static art to GIF only on delivery", async () => {
    const deps = createDeps();
    await deps.view();
    await send(deps);
    const sent = vi.mocked(deps.sender.sendWithProof).mock.calls[0]![0] as unknown as { bytes: Uint8Array; mediaType: string };
    expect(sent.mediaType).toBe("image/gif");
    expect(new GifReader(sent.bytes).numFrames()).toBe(1);
    deps.projection.clearAll();
  });

  it("requires a category, a description and completed actual viewing without classifier calls", async () => {
    const deps = createDeps();
    const assetId = stickerId.slice(0, 32);
    expect(await deps.execute(deps.tool("sticker_steal"), { asset_id: assetId, description: "d" })).toMatchObject({
      error: { code: "sticker_classification_required" },
    });
    expect(await deps.execute(deps.tool("sticker_steal"), { asset_id: assetId, category: "meme" })).toMatchObject({
      error: { code: "sticker_description_invalid" },
    });
    expect(await deps.execute(deps.tool("sticker_steal"), { asset_id: assetId, category: "meme", description: "d" })).toMatchObject({
      error: { code: "sticker_image_read_required" },
    });
    deps.messages.push(
      createAssistantMessage([{ type: "tool-call", toolName: "read", toolCallId: "read-call", input: { uri: `asset://${assetId}` } }]),
      createToolMessage([
        {
          type: "tool-result",
          toolName: "read",
          toolCallId: "read-call",
          output: { type: "content", value: [{ type: "image-data", data: Buffer.from(pngBytes).toString("base64"), mediaType: "image/png" }] },
        },
      ]),
    );
    expect(await deps.execute(deps.tool("sticker_steal"), { asset_id: assetId, category: "meme", description: "猫摊手，无奈时发" })).toMatchObject({
      ok: true,
      status: "created",
      description: "猫摊手，无奈时发",
    });
    expect(deps.store.save).toHaveBeenCalledWith(expect.objectContaining({ description: "猫摊手，无奈时发" }), expect.anything());
  });

  it("preserves manual collection and invalid/missing asset behavior", async () => {
    const deps = createDeps();
    expect(await deps.execute(deps.tool("sticker_steal"), { asset_id: "bad", category: "manual", description: "d" })).toMatchObject({
      error: { code: "sticker_asset_id_invalid" },
    });
    deps.assets.get.mockRejectedValueOnce(new Error("gone"));
    expect(await deps.execute(deps.tool("sticker_steal"), { asset_id: "a".repeat(32), category: "manual", description: "d" })).toMatchObject({
      error: { code: "sticker_asset_not_found" },
    });
    expect(deps.store.save).not.toHaveBeenCalled();
  });

  it("lists categories without conditions; any condition, even a limit alone, is a search that knows what this conversation sent", async () => {
    const deps = createDeps();
    expect(await deps.execute(deps.tool("sticker_search"), {})).toEqual({
      ok: true,
      categories: [{ category: "meme", count: 1 }],
      message: "已返回分类列表",
    });
    expect(deps.store.search).not.toHaveBeenCalled();
    deps.store.recentSends.mockResolvedValue([stickerId]);
    expect(await deps.execute(deps.tool("sticker_search"), { query: "无语", limit: 5 })).toMatchObject({
      stickers: [{ id: stickerId, category: "meme", description: expect.any(String), recentlyUsed: false }],
    });
    expect(deps.store.search).toHaveBeenCalledWith("global", { query: "无语", limit: 5, recent: new Set([stickerId]) });
    expect(deps.store.markUsed).not.toHaveBeenCalled();
    await deps.execute(deps.tool("sticker_search"), { limit: 5 });
    expect(deps.store.search).toHaveBeenCalledTimes(2);
  });

  it("refuses a sticker sent in this conversation's last sends with a clear code and sentence, and names it in the send_message failure", async () => {
    const deps = createDeps();
    await deps.view();
    deps.store.recentSends.mockResolvedValueOnce([stickerId]);
    expect(await send(deps)).toMatchObject({ ok: false, error: { code: "sticker_recently_used", message: "这张最近在这个会话发过，换一张或这次不发。" } });
    expect(deps.sender.sendWithProof).not.toHaveBeenCalled();
    expect(await send(deps)).toMatchObject({ ok: true });
    expect(deps.store.recordSend).toHaveBeenCalledWith(expect.any(String), stickerId);
    deps.projection.clearAll();
  });

  it.each([
    '<text><sticker id="example"/></text>',
    '<text><img src="artifact://sticker/id"/></text>',
    '<inner_thought><sticker id="example"/></inner_thought>visible text',
  ])("allows literal or stripped sticker examples %s", (message) => {
    expect(stickerSendMessageBlockReason({ messages: [message] })).toBeUndefined();
  });

  it.each(['<sticker id="a"/>', '<message><sticker id="a"/></message>'])("blocks a bare sticker element %s", (message) => {
    expect(stickerSendMessageBlockReason({ messages: [message] })).toBe("sticker_send_required");
    expect(stickerSendMessageBlockReason({ messages: [message], mode: "raw" })).toBeUndefined();
  });
});
