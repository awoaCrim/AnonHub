import type { DeviceView } from "@yesimbot/contracts";
import { onScopeDispose, ref, type Ref } from "vue";

import { loadDevices } from "./devices";

/** How often the computers' connection is read again while the page is looked at. */
const REFRESH_MS = 15_000;

/** A computer as last read; `online` is absent while the latest read failed. */
export type ComputerView = Omit<DeviceView, "online"> & { online?: boolean };

/**
 * The instance's computers, kept current while the page is looked at and read again as it comes back into view.
 * `failed` runs when the first read fails; a later one keeps the list, without saying who is connected.
 */
export function useComputers(failed: () => void = () => {}): Ref<ComputerView[]> {
  const computers = ref<ComputerView[]>([]);
  let disposed = false,
    first = true,
    latest = 0,
    readAt = 0,
    timer: ReturnType<typeof setTimeout> | undefined;
  const unknown = () => (computers.value = computers.value.map((device) => ({ ...device, online: undefined })));
  const read = async () => {
    clearTimeout(timer);
    const turn = ++latest;
    let next: ComputerView[] | undefined;
    try {
      next = (await loadDevices(!first)).devices.filter((device) => !device.revokedAt);
    } catch {
      next = undefined;
    }
    // Another read started meanwhile, which answers for this one.
    if (disposed || turn !== latest) return;
    if (!next && first) failed();
    first = false;
    if (next) {
      computers.value = next;
      readAt = Date.now();
    } else unknown();
    if (!document.hidden) timer = setTimeout(() => void read(), REFRESH_MS);
  };
  const visibility = () => {
    if (document.hidden) return clearTimeout(timer);
    // Who was connected before a longer absence says nothing about now.
    if (Date.now() - readAt > REFRESH_MS) unknown();
    void read();
  };
  document.addEventListener("visibilitychange", visibility);
  void read();
  onScopeDispose(() => {
    disposed = true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", visibility);
  });
  return computers;
}
