/**
 * The machine's time. The conventions' own clock and atomic writes are in `@yesimbot/foundation`, which would make this
 * script ten times its size: it is one small file sent to the user's computer, so it keeps to Node's built-ins.
 */
export function now(): number {
  // oxlint-disable-next-line no-restricted-properties
  return Date.now();
}
