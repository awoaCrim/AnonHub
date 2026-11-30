import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChannelContext } from "koishi-plugin-yesimbot";
import { afterEach, describe, expect, it } from "vitest";

import { StickerFileStore } from "../src/files.js";
import { StickerStore } from "../src/store.js";
import { scopeKeyFor } from "../src/types.js";
import { createStickerStore, createTableSpy, disposeStickerStorage, useStickerStorage } from "./helpers.js";

const sharedScope: ChannelContext = { type: "guild", selfId: "bot", platform: "test", channelId: "room-1", guildId: "room-1" };

const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const webpBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38]);

describe("StickerStore", () => {
  let baseDir = "";

  afterEach(async () => {
    await disposeStickerStorage();
    if (baseDir) await rm(baseDir, { recursive: true, force: true });
  });

  async function createStore() {
    baseDir = await mkdtemp(join(tmpdir(), "sticker-store-"));
    const files = new StickerFileStore(join(baseDir, "data", "files"));
    await useStickerStorage();
    const model = createTableSpy();
    const store = createStickerStore(model, files);
    await store.ensure();
    return { store, files, model };
  }

  const item = (store: StickerStore, scopeKey: string, bytes: Uint8Array, category: string, description = "") =>
    store.save({ scopeKey, bytes, mediaType: "image/png", category, description, source: { kind: "steal" } });

  it("saves content-addressed stickers and deduplicates by bytes", async () => {
    const { store } = await createStore();
    const first = await item(store, "global", pngBytes, "meme", "猫摊手，无奈");
    expect(first).toMatchObject({ status: "created", sticker: { description: "猫摊手，无奈", disabled: false, deletedAt: null } });

    const second = await item(store, "global", pngBytes, "other", "别的描述");
    expect(second.status).toBe("duplicate");
    expect(second.sticker.id).toBe(first.sticker.id);
    expect(second.sticker).toMatchObject({ category: "meme", description: "猫摊手，无奈" });
  });

  it("gives a duplicate without a description its first one, and brings a binned sticker back", async () => {
    const { store } = await createStore();
    const first = await item(store, "global", pngBytes, "meme");
    expect(first.sticker.description).toBe("");
    expect(await item(store, "global", pngBytes, "meme", "补上的描述")).toMatchObject({ status: "duplicate", sticker: { description: "补上的描述" } });
    await store.trash("global", first.sticker.id);
    expect(await store.get("global", first.sticker.id)).toBeNull();
    expect(await item(store, "global", pngBytes, "meme", "x")).toMatchObject({ status: "created", sticker: { deletedAt: null, description: "补上的描述" } });
    expect(await store.get("global", first.sticker.id)).not.toBeNull();
  });

  it("describes, switches off and bins a sticker, and keeps those out of search, categories, random and delivery", async () => {
    const { store } = await createStore();
    const a = (await item(store, "global", new Uint8Array([...pngBytes, 1]), "a", "开心地跳")).sticker.id;
    const b = (await item(store, "global", new Uint8Array([...pngBytes, 2]), "b", "难过地哭")).sticker.id;
    const c = (await item(store, "global", new Uint8Array([...pngBytes, 3]), "c", "生气跺脚")).sticker.id;

    await store.setDescription("global", a, "开心地转圈");
    expect((await store.search("global", { query: "转圈" }))[0]).toMatchObject({ id: a, description: "开心地转圈" });

    await store.setDisabled("global", b, true);
    await store.trash("global", c);
    expect((await store.search("global", {})).map((value) => value.id)).toEqual([a]);
    expect((await store.listCategories("global")).map((value) => value.category)).toEqual(["a"]);
    expect((await store.search("global", { disabled: true })).map((value) => value.id)).toEqual([b]);
    expect((await store.random("global"))?.id).toBe(a);
    expect(await store.get("global", b)).toBeNull();
    expect(await store.bindForDelivery("global", b)).toBeNull();
    expect(await store.bindForDelivery("global", c)).toBeNull();
    expect((await store.listTrashed()).map((value) => value.id)).toEqual([c]);

    await store.setDisabled("global", b, false);
    await store.restore("global", c);
    expect((await store.search("global", {})).map((value) => value.id).sort()).toEqual([a, b, c].sort());
    await expect(store.setDescription("global", "f".repeat(64), "x")).rejects.toThrow();
  });

  it("searches by meaning: relevance first, then the lately sent and the often used fall back", async () => {
    const { store } = await createStore();
    const thanks = (await item(store, "global", new Uint8Array([...pngBytes, 1]), "感谢", "小熊双手合十，表示感谢")).sticker.id;
    const thanks2 = (await item(store, "global", new Uint8Array([...pngBytes, 2]), "感谢", "小狗鞠躬，谢谢你")).sticker.id;
    const sleepy = (await item(store, "global", new Uint8Array([...pngBytes, 3]), "困", "猫趴在桌上睡着了，好困")).sticker.id;

    expect((await store.search("global", { query: "好困想睡觉" }))[0]!.id).toBe(sleepy);
    expect((await store.search("global", { query: "好困想睡觉" })).map((value) => value.id)).not.toContain(thanks);
    expect((await store.search("global", { query: "表示感谢" }))[0]!.id).toBe(thanks);
    expect(await store.search("global", { query: "完全无关的火星语" })).toEqual([]);
    expect((await store.search("global", { category: "感谢" })).map((value) => value.id).sort()).toEqual([thanks, thanks2].sort());

    const recent = await store.search("global", { query: "感谢", recent: new Set([thanks]) });
    expect(recent.map((value) => [value.id, value.recentlyUsed])).toEqual([
      [thanks2, false],
      [thanks, true],
    ]);
    await store.markUsed("global", thanks2);
    await store.markUsed("global", thanks2);
    await store.markUsed("global", thanks2);
    expect((await store.search("global", { query: "感谢" }))[0]!.id).toBe(thanks);
  });

  it("keeps the latest sends of a conversation, ten deep", async () => {
    const { store } = await createStore();
    for (let index = 0; index < 12; index++) await store.recordSend("room", `s${index}`);
    const recent = await store.recentSends("room");
    expect(recent).toHaveLength(10);
    expect(recent[0]).toBe("s11");
    expect(await store.recentSends("elsewhere")).toEqual([]);
  });

  it("lists one picture without a description once, and fills only the empty rows", async () => {
    const { store } = await createStore();
    const channel = scopeKeyFor(sharedScope, { scope: "channel" });
    await item(store, "global", pngBytes, "meme");
    await item(store, channel, pngBytes, "meme", "已经写好的");
    await item(store, "global", new Uint8Array([...pngBytes, 9]), "x", "有描述");
    expect((await store.listUndescribed()).map((value) => value.id)).toHaveLength(1);
    expect(await store.describeUndescribed((await store.listUndescribed())[0]!.id, "新写的")).toBe(1);
    expect((await store.search(channel, {}))[0]!.description).toBe("已经写好的");
    expect((await store.search("global", { category: "meme" }))[0]!.description).toBe("新写的");
    expect(await store.listUndescribed()).toEqual([]);
  });

  it("purges only what is in the bin, and reads its picture for the thumbnail", async () => {
    const { store, files } = await createStore();
    const id = (await item(store, "global", pngBytes, "meme", "d")).sticker.id;
    await expect(store.purgeTrashed("global", id)).rejects.toThrow();
    expect(await store.readTrashed("global", id)).toBeNull();
    await store.trash("global", id);
    expect(await store.readTrashed("global", id)).toMatchObject({ mime: "image/png" });
    expect(await store.purgeTrashed("global", id)).toMatchObject({ removed: 1, files: 1 });
    expect(await files.list()).toHaveLength(0);
  });

  it("isolates channel scope keys by bot identity", () => {
    expect(scopeKeyFor(sharedScope, { scope: "channel" })).toBe(JSON.stringify(["conversation-v2", "test", "bot", "guild", "room-1"]));
    expect(scopeKeyFor({ ...sharedScope, selfId: "bot-2" }, { scope: "channel" })).toBe(
      JSON.stringify(["conversation-v2", "test", "bot-2", "guild", "room-1"]),
    );
  });

  it("isolates global and channel rows while sharing content files", async () => {
    const { store, files } = await createStore();
    await item(store, "global", pngBytes, "global-meme");
    const channelKey = scopeKeyFor(sharedScope, { scope: "channel" });
    await item(store, channelKey, pngBytes, "channel-meme");

    expect((await store.listCategories("global")).map((item) => item.category)).toEqual(["global-meme"]);
    expect((await store.listCategories(channelKey)).map((item) => item.category)).toEqual(["channel-meme"]);
    expect(await files.exists(await contentId(store, "global"))).toBe(true);
  });

  it("removes files only after the last referencing scope is gone", async () => {
    const { store, files } = await createStore();
    const globalKey = "global";
    const channelKey = scopeKeyFor(sharedScope, { scope: "channel" });
    const id = (await item(store, globalKey, pngBytes, "meme")).sticker.id;
    await item(store, channelKey, pngBytes, "meme");

    await store.deleteSticker(globalKey, id);
    expect(await files.list()).toHaveLength(1);

    await store.deleteSticker(channelKey, id);
    expect(await files.list()).toHaveLength(0);
  });

  it("cleanup deletes orphan files and reports missing records", async () => {
    const { store, files } = await createStore();
    await item(store, "global", pngBytes, "meme");
    await files.write(webpBytes, "0000000000000000000000000000000000000000000000000000000000000000");
    const result = await store.cleanup();
    expect(result.deletedOrphanFiles).toBe(1);
    expect(result.missingFiles).toHaveLength(0);
  });
});

async function contentId(store: StickerStore, scopeKey: string): Promise<string> {
  const rows = await store.listByScopeKey(scopeKey);
  return rows[0]!.id;
}
