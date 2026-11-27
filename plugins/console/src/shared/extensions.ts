/**
 * An extension this instance installed from npm, as 我的扩展 lists it.
 * `module` is its module ID: its settings are that module's (`config/<module>.json`).
 */
export interface ExtensionItem {
  name: string;
  version?: string;
  module?: string;
  status: "installing" | "running" | "disabled" | "waiting" | "failed";
  /** A registered code: why it did not install, load or start. */
  error?: string;
}
