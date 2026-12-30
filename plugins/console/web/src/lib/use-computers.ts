import type { DeviceView } from "@yesimbot/contracts";
import { onScopeDispose, ref, type Ref } from "vue";

import { loadDevices } from "./devices";

/** How often the computers' connection is read again while the page is looked at. */
const REFRESH_MS = 15_000;

/** The instance's computers, kept current while the page is open. `failed` runs when the first read fails; a later one keeps what is shown. */
export function useComputers(failed: () => void = () => {}): Ref<DeviceView[]> {
  const computers = ref<DeviceView[]>([]);
  let disposed = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  const read = async (first: boolean) => {
    try {
      if (first || !document.hidden) {
        const { devices } = await loadDevices(!first);
        if (!disposed) computers.value = devices.filter((device) => !device.revokedAt);
      }
    } catch {
      if (first && !disposed) failed();
    }
    if (!disposed) timer = setTimeout(() => void read(false), REFRESH_MS);
  };
  void read(true);
  onScopeDispose(() => {
    disposed = true;
    clearTimeout(timer);
  });
  return computers;
}
