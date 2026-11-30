import { stateDb } from "@yesimbot/foundation";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SqliteStickerTable } from "../src/table.js";
import type { StickerRow } from "../src/types.js";
import { disposeStickerStorage, useStickerStorage } from "./helpers.js";

function row(contentId: string, overrides: Partial<StickerRow> = {}): StickerRow {
  return {
    id: `global:${contentId}`,
    contentId,
    scopeKey: "global",
    category: "meme",
    description: "一只猫摊手，无奈",
    disabled: false,
    deletedAt: null,
    mime: "image/png",
    size: 12,
    source: { kind: "steal", platform: "onebot", channelId: "room", userId: "u", messageId: "m" },
    usageCount: 2,
    lastUsedAt: "2026-01-02T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

beforeEach(useStickerStorage);
afterEach(disposeStickerStorage);

describe("SqliteStickerTable", () => {
  it("round-trips a row; a null last use, a binned and a switched-off state stay as they were", async () => {
    const table = new SqliteStickerTable();
    await table.insert(row("a"));
    const bare = row("b", { description: "", lastUsedAt: null, source: { kind: "import" }, disabled: true, deletedAt: "2026-02-01T00:00:00.000Z" });
    await table.insert(bare);
    expect(await table.find({ contentId: "a" })).toEqual([row("a")]);
    expect(await table.find({ contentId: "b" })).toEqual([bare]);
  });

  it("reads a row of the first layout, which has no notes, as undescribed, on and not binned", async () => {
    const table = new SqliteStickerTable();
    await table.find({});
    stateDb()
      .prepare(
        "INSERT INTO sticker_manager_items (id, content_id, scope_key, category, tags, mime, size, source, usage_count, last_used_at, created_at, updated_at) VALUES ('global:old', 'old', 'global', 'meme', '[\"猫\"]', 'image/png', 1, '{\"kind\":\"import\"}', 5, NULL, 'x', 'x')",
      )
      .run();
    expect(await table.find({ contentId: "old" })).toEqual([
      row("old", { id: "global:old", description: "", usageCount: 5, lastUsedAt: null, source: { kind: "import" }, createdAt: "x", updatedAt: "x", size: 1 }),
    ]);
    expect(await table.update({ id: "global:old" }, { description: "写上了" })).toBe(1);
    expect((await table.find({ contentId: "old" }))[0]).toMatchObject({ description: "写上了", disabled: false, deletedAt: null });
  });

  it("finds by equality on the given fields, in insertion order, and everything for an empty query", async () => {
    const table = new SqliteStickerTable();
    await table.insert(row("z"));
    await table.insert(row("a", { category: "other" }));
    await table.insert(row("m", { scopeKey: "group", id: "group:m" }));
    expect((await table.find({})).map((value) => value.contentId)).toEqual(["z", "a", "m"]);
    expect((await table.find({ scopeKey: "global" })).map((value) => value.contentId)).toEqual(["z", "a"]);
    expect((await table.find({ scopeKey: "global", category: "other" })).map((value) => value.contentId)).toEqual(["a"]);
    expect(await table.find({ scopeKey: "global", contentId: "m" })).toEqual([]);
  });

  it("rejects a second row with the same id", async () => {
    const table = new SqliteStickerTable();
    await table.insert(row("a"));
    await expect(table.insert(row("a"))).rejects.toThrow();
    expect(await table.find({})).toHaveLength(1);
  });

  it("updates every matching row and returns how many matched; a miss returns 0", async () => {
    const table = new SqliteStickerTable();
    await table.insert(row("a"));
    await table.insert(row("b"));
    await table.insert(row("c", { scopeKey: "group", id: "group:c" }));
    expect(await table.update({ scopeKey: "global", category: "meme" }, { category: "new", updatedAt: "later" })).toBe(2);
    expect((await table.find({ scopeKey: "global" })).map((value) => [value.category, value.updatedAt])).toEqual([
      ["new", "later"],
      ["new", "later"],
    ]);
    expect((await table.find({ scopeKey: "group" }))[0]!.category).toBe("meme");
    expect(await table.update({ id: "global:a" }, { usageCount: 3, lastUsedAt: null, disabled: true })).toBe(1);
    expect((await table.find({ contentId: "a" }))[0]).toMatchObject({ usageCount: 3, lastUsedAt: null, disabled: true, description: "一只猫摊手，无奈" });
    expect(await table.update({ id: "global:a" }, { deletedAt: "t" })).toBe(1);
    expect(await table.update({ id: "global:a" }, { deletedAt: null, disabled: false })).toBe(1);
    expect((await table.find({ contentId: "a" }))[0]).toMatchObject({ disabled: false, deletedAt: null });
    expect(await table.update({ id: "nobody" }, { category: "x" })).toBe(0);
  });

  it("removes the matching rows with their notes and returns how many", async () => {
    const table = new SqliteStickerTable();
    await table.insert(row("a"));
    await table.insert(row("b", { category: "other" }));
    expect(await table.remove({ scopeKey: "global", category: "other" })).toBe(1);
    expect(await table.remove({ contentId: "nobody" })).toBe(0);
    expect((await table.find({})).map((value) => value.contentId)).toEqual(["a"]);
    expect(stateDb().prepare("SELECT count(*) AS n FROM sticker_manager_notes").get()).toEqual({ n: 1 });
  });

  it("keeps the latest sends per conversation, newest first, and drops the old ones", async () => {
    const table = new SqliteStickerTable();
    for (let index = 0; index < 60; index++) await table.recordSend("room", `s${index}`, "t");
    await table.recordSend("other", "x", "t");
    expect(await table.recentSends("room", 3)).toEqual(["s59", "s58", "s57"]);
    expect(await table.recentSends("room", 100)).toHaveLength(50);
    expect(await table.recentSends("other", 10)).toEqual(["x"]);
    expect(await table.recentSends("nowhere", 10)).toEqual([]);
  });
});
