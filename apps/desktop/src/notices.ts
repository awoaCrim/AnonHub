import { Notification } from "electron";

/** Held until dealt with: a collected notification no longer answers its click. */
const shown = new Set<Notification>();

/** A system notification; where the system has none, nothing. */
export function notify(title: string, body: string, click?: () => void): void {
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title, body });
  shown.add(notification);
  notification.on("click", () => {
    shown.delete(notification);
    click?.();
  });
  notification.on("close", () => shown.delete(notification));
  notification.show();
}
