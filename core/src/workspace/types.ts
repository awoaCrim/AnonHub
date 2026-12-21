export type WorkspaceMountKind = "persistent" | "read-only" | "overlay";

// ============================================================================
// 配置类型
// ============================================================================

export interface MountSpec {
  readonly source: string;
  readonly target: string;
  readonly mode: "rw" | "ro" | "overlay";
}

export const DEFAULT_BASH_TIMEOUT_SECONDS = 30;

export interface SandboxBashConfig {
  readonly mounts?: MountSpec[];
  readonly enableNetwork?: boolean;
  readonly enablePython?: boolean;
  readonly enableJavascript?: boolean;
  readonly timeoutSeconds?: number;
}

export interface WorkspacePluginConfig {
  readonly computer?: WorkspaceComputerConfig;
  readonly rendererUrl?: string;
  readonly bash?: SandboxBashConfig;
}

export interface WorkspaceComputerConfig {
  readonly deviceId: string;
}

export interface WorkspaceMountSummary {
  path: string;
  kind: WorkspaceMountKind;
}
