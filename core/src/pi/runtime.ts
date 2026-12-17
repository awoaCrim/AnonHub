/** pi's packages, as one loaded set. */
export interface PiModules {
  readonly context: typeof import("@earendil-works/chord/context");
  readonly durable: typeof import("@earendil-works/pi-durable");
  readonly codemode: typeof import("@earendil-works/pi-durable/codemode");
  readonly sqlite: typeof import("@earendil-works/pi-durable/storage/sqlite/node");
  readonly ai: typeof import("@earendil-works/pi-ai");
  readonly sandbox: typeof import("@earendil-works/pi-codemode");
}

let loading: Promise<PiModules> | undefined;

/**
 * pi's packages are ESM only, and Core is also built for `require` (the console loads it so): they are loaded on first
 * use through the runtime's own `import()`, and the rest of Core imports their types only.
 */
export function loadPi(): Promise<PiModules> {
  loading ??= (async () => {
    const [context, durable, codemode, sqlite, ai, sandbox] = await Promise.all([
      import("@earendil-works/chord/context"),
      import("@earendil-works/pi-durable"),
      import("@earendil-works/pi-durable/codemode"),
      import("@earendil-works/pi-durable/storage/sqlite/node"),
      import("@earendil-works/pi-ai"),
      import("@earendil-works/pi-codemode"),
    ]);
    return { context, durable, codemode, sqlite, ai, sandbox };
  })();
  return loading;
}
