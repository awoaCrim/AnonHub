import { expect, it, vi } from "vitest";

import { createEditorRegistry } from "../web/src/lib/editor-guard";
it("aggregates nested editors into one leave confirmation and keeps changes on cancel", async () => {
  const registry = createEditorRegistry();
  let dirty = true;
  const dispose = registry.register(
    () => dirty,
    () => false,
  );
  registry.register(
    () => false,
    () => false,
  );
  let resolve!: (v: boolean) => void;
  const confirm = vi.fn(
    () =>
      new Promise<boolean>((r) => {
        resolve = r;
      }),
  );
  const first = registry.leave(confirm),
    second = registry.leave(confirm);
  expect(confirm).toHaveBeenCalledTimes(1);
  resolve(false);
  expect(await first).toBe(false);
  expect(await second).toBe(false);
  expect(registry.changed()).toBe(true);
  dirty = false;
  expect(await registry.leave(confirm)).toBe(true);
  expect(confirm).toHaveBeenCalledTimes(1);
  dirty = true;
  dispose();
  expect(registry.changed()).toBe(false);
});
// Production, 2026-12-22: closing the settings window did nothing while a save was on its way.
it("leaves at once while a save is on its way, and waits only for edits the page alone holds", async () => {
  const registry = createEditorRegistry();
  let saving = true,
    dirty = false;
  const dispose = registry.register(
    () => dirty,
    () => saving,
  );
  const confirm = vi.fn(async () => true);
  expect(await registry.leave(confirm, 0)).toBe(true);
  dirty = true;
  setTimeout(() => (saving = dirty = false), 120);
  expect(await registry.leave(confirm, 2000)).toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  saving = dirty = true;
  expect(await registry.leave(confirm, 100)).toBe(false);
  dispose();
  expect(await registry.leave(confirm)).toBe(true);
});
