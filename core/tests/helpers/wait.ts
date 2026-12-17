import { vi } from "vitest";

/**
 * Waits for a background task to get somewhere. The engine runs on its own; under a loaded test run it takes longer
 * than `vi.waitFor`'s one second to reach a step, so the default here is four seconds, still inside a test's five.
 */
export function waitForTask<T>(callback: () => T | Promise<T>, options: { timeout?: number; interval?: number } = {}): Promise<T> {
  return vi.waitFor(callback, { timeout: 4_000, ...options });
}
