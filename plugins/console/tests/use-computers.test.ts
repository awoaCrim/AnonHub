import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { effectScope } from "vue";

const loadDevices = vi.hoisted(() => vi.fn());
vi.mock("../web/src/lib/devices", () => ({ loadDevices }));

import { useComputers } from "../web/src/lib/use-computers";

const page = Object.assign(new EventTarget(), { hidden: false });
const look = async (hidden: boolean) => {
  page.hidden = hidden;
  page.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
};
const listed = (online: boolean) => ({ available: true, devices: [{ deviceId: "pc", online }] });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", page);
  loadDevices.mockReset().mockResolvedValue(listed(true));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("reads nothing while the page is hidden, and at once when it is looked at again", async () => {
  const scope = effectScope();
  const computers = scope.run(() => useComputers())!;
  await vi.advanceTimersByTimeAsync(0);
  expect(computers.value).toMatchObject([{ deviceId: "pc", online: true }]);
  await look(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(loadDevices).toHaveBeenCalledTimes(1);
  loadDevices.mockResolvedValue(listed(false));
  await look(false);
  expect(loadDevices).toHaveBeenCalledTimes(2);
  expect(computers.value).toMatchObject([{ online: false }]);
  scope.stop();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(loadDevices).toHaveBeenCalledTimes(2);
});

it("no longer says who is connected once a read failed, until one works again", async () => {
  const scope = effectScope();
  const failed = vi.fn();
  const computers = scope.run(() => useComputers(failed))!;
  await vi.advanceTimersByTimeAsync(0);
  loadDevices.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(computers.value).toEqual([{ deviceId: "pc", online: undefined }]);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(computers.value).toMatchObject([{ online: true }]);
  expect(failed).not.toHaveBeenCalled();
  scope.stop();
});
