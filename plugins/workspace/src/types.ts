export type WorkspaceMountKind = "persistent" | "read-only" | "overlay";

// ============================================================================
// 配置类型
// ============================================================================

export interface MountSpec {
  readonly source: string;
  readonly target: string;
  readonly mode: "rw" | "ro" | "overlay";
}

export interface SandboxBashConfig {
  readonly mounts?: MountSpec[];
  readonly enableNetwork?: boolean;
  readonly enablePython?: boolean;
  readonly enableJavascript?: boolean;
  readonly timeoutSeconds?: number;
}

export interface WorkspacePluginConfig {
  readonly computer?: WorkspaceComputerConfig;
  readonly storage?: { kind: "conversation" | "shared" | "device"; deviceId?: string; spaceId?: string; path?: string };
  readonly htmlRendererUrl?: string;
  readonly bash?: SandboxBashConfig;
}

export interface WorkspaceComputerConfig {
  readonly deviceId: string;
  /** A registry chat model that operates the desktop on screenshots; absent means no `computer_use`. */
  readonly desktopModel?: string;
  readonly desktopTimeoutSeconds?: number;
}

export interface WorkspaceMountSummary {
  path: string;
  kind: WorkspaceMountKind;
}
