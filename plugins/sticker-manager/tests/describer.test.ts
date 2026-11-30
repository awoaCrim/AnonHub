import { configureLogging, type LogRecord } from "@yesimbot/foundation";
import { generateText } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("ai", () => ({ generateText: vi.fn() }));

import { StickerDescriber } from "../src/describer.js";
import type { StickerStore } from "../src/store.js";
import { sticker } from "./preview-fixtures.js";

function harness(options: { image?: boolean | "undeclared"; unavailable?: boolean; chosen?: boolean } = {}) {
  const model = {};
  const records: LogRecord[] = [];
  configureLogging({ sink: (record) => records.push(record) });
  const stickers = [
    sticker({ id: "a".repeat(64), description: "" }),
    sticker({ id: "b".repeat(64), description: "" }),
    sticker({ id: "c".repeat(64), description: "" }),
  ];
  const done = new Set<string>();
  const store = {
    listUndescribed: vi.fn(async () => stickers.filter((item) => !done.has(item.id))),
    readBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
    describeUndescribed: vi.fn(async (id: string) => {
      done.add(id);
      return 1;
    }),
  };
  const resolve = vi.fn(() => {
    if (options.unavailable) throw new Error("no auxiliary model");
    return {
      model: model as never,
      entry: options.image === "undeclared" ? {} : { modalities: { input: options.image === false ? ["text"] : ["text", "image"] } },
      ...(options.chosen ? { chosen: true } : {}),
    };
  });
  return { describer: new StickerDescriber(store as unknown as StickerStore, resolve), store, resolve, records, model };
}

afterEach(() => vi.clearAllMocks());

describe("sticker description writer", () => {
  it("describes the pictures without one, in order, with the auxiliary model, and skips one that fails", async () => {
    vi.mocked(generateText)
      .mockResolvedValueOnce({ text: "  猫摊手，\n无奈时发  " } as never)
      .mockRejectedValueOnce(new Error("provider down"))
      .mockResolvedValueOnce({ text: "" } as never);
    const value = harness();

    expect(await value.describer.run(new AbortController().signal)).toEqual({ described: 1, failed: 2 });
    expect(value.store.describeUndescribed).toHaveBeenCalledOnce();
    expect(value.store.describeUndescribed).toHaveBeenCalledWith("a".repeat(64), "猫摊手， 无奈时发");
    expect(vi.mocked(generateText).mock.calls[0]![0]).toMatchObject({ model: value.model });
    expect(value.records.filter((record) => record.event === "sticker_describer.failed")).toHaveLength(2);

    // A picture that failed is not tried again in this process.
    vi.mocked(generateText).mockResolvedValue({ text: "新的一句" } as never);
    expect(await value.describer.run(new AbortController().signal)).toEqual({ described: 0, failed: 0 });
    expect(generateText).toHaveBeenCalledTimes(3);
  });

  it("trusts a model the owner chose for descriptions even when its metadata declares no image input", async () => {
    vi.mocked(generateText).mockResolvedValue({ text: "女孩惊讶张嘴，配字玩这么大，看到离谱操作时发" } as never);
    const chosen = harness({ image: "undeclared", chosen: true });
    expect(await chosen.describer.run(new AbortController().signal)).toEqual({ described: 3, failed: 0 });
    const auxiliary = harness({ image: "undeclared" });
    expect(await auxiliary.describer.run(new AbortController().signal)).toMatchObject({ unsupported: true });
  });

  it("does nothing when the auxiliary model takes no pictures or is not configured", async () => {
    const text = harness({ image: false });
    expect(await text.describer.run(new AbortController().signal)).toEqual({ unsupported: true, described: 0, failed: 0 });
    expect(text.store.listUndescribed).not.toHaveBeenCalled();
    const missing = harness({ unavailable: true });
    expect(await missing.describer.run(new AbortController().signal)).toEqual({ described: 0, failed: 0 });
    expect(generateText).not.toHaveBeenCalled();
  });

  it("stops at once when aborted", async () => {
    const value = harness();
    const controller = new AbortController();
    vi.mocked(generateText).mockImplementation(async () => {
      controller.abort();
      return { text: "一句" } as never;
    });
    await value.describer.run(controller.signal);
    expect(generateText).toHaveBeenCalledOnce();
  });
});
