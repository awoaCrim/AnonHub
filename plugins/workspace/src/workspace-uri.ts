/**
 * A workspace file's reference. `workspace://<device>/<path>` is a file in that computer's workspace, wherever it is
 * read from (user, 2026-12-20: a bot's task on its own computer wrote a file, and reading it looked on the chat's
 * computer); `workspace:///<path>` is one in the workspace of the computer in use.
 */
export interface WorkspaceRef {
  readonly device?: string;
  readonly path: string;
}

/** The URL parser percent-encodes a name that is not ASCII; it is decoded. */
export function parseWorkspaceUri(uri: string): WorkspaceRef | undefined {
  const match = /^workspace:\/\/([0-9a-fA-F-]{36})?\/([^?#]+)$/.exec(uri);
  if (!match) return undefined;
  let path: string;
  try {
    path = decodeURIComponent(match[2]!);
  } catch {
    return undefined;
  }
  if (!isSafeRelativePath(path)) return undefined;
  return match[1] ? { device: match[1].toLowerCase(), path } : { path };
}

/** The reference to a file in a computer's workspace. */
export function workspaceUri(device: string, path: string): string {
  return `workspace://${device}/${path}`;
}

/**
 * `value` with each whole-string `workspace:///` reference in it, at its top level or in a list there, pinned to
 * `device`; the same value when there is none.
 */
export function pinWorkspaceUris(value: unknown, device: string): unknown {
  const pin = (item: unknown) =>
    typeof item === "string" && item.startsWith("workspace:///") ? workspaceUri(device, item.slice("workspace:///".length)) : item;
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const pinned = Array.isArray(item) ? item.map(pin) : pin(item);
      if (Array.isArray(item) ? (pinned as unknown[]).some((entry, index) => entry !== item[index]) : pinned !== item) changed = true;
      return [key, pinned];
    }),
  );
  return changed ? next : value;
}

export function isSafeRelativePath(path: string): boolean {
  if (!path || path.includes("%") || path.startsWith("/") || path.endsWith("/")) return false;
  return path.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}
