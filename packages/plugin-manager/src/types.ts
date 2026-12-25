import type { DeploymentMode } from "./deploy";
import type { CommandExecutor, RegisteredCheck, RequirementResult } from "./requirements";

export class PluginError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "PluginError";
  }
}

export interface PluginSource {
  type: "directory" | "npm" | "env" | "builtin";
  path?: string;
  mode?: "link" | "copy";
  fingerprint?: string;
  registry?: string;
}

export interface NpmInstallOrigin {
  type: "npm";
  registry: string;
  integrity?: string;
  deps_integrity?: string | null;
}

export interface PluginEntry {
  version: string;
  enabled: boolean;
  kind: string;
  source: PluginSource;
  integrity?: string;
  /** npm tarball SRI recorded at install; used to export a reproducible lock. */
  release_integrity?: string;
  deps_integrity?: string | null;
  /** Previous package names. The current key is the npm name now in use. */
  aliases?: string[];
  /** First-seen id for the data directory so a package rename does not move user data. */
  data_id?: string;
  installed_at: string;
  data_version: number;
  rollback?: "safe" | "backup_required" | "blocked";
  pending?: {
    action: "update" | "uninstall";
    to?: string;
    restart: string;
    /** Link install replaced by a copy, restored if the copy is canceled or rolled back. */
    previous_source?: PluginSource;
  };
  status?: string;
  uninstalled?: boolean;
  /** Export names from contributes.drivers. */
  connector_types?: string[];
  /** connector_type values of the loaded drivers. The traffic gate matches these. */
  instance_types?: string[];
  dev?: boolean;
  activation?: string[];
  requirement_results?: RequirementResult[];
}

export interface StateFile {
  plugins: Record<string, PluginEntry>;
}

export interface Manifest {
  id: string;
  version: string;
  kind: string;
  dataVersion: number;
  rollback: "safe" | "backup_required" | "blocked";
  requirements: unknown;
  connectorTypes: string[];
  migrations?: string;
  activation?: string[];
  restart?: string;
  engines?: string;
  platforms?: string[];
  nodeAbi?: number;
  children?: string[];
  aliases?: string[];
}

export interface OpenOptions {
  pluginDir: string;
  dataRoot: string;
  databasePath: string;
  now?: () => Date;
  stableMs?: number;
  load?: (id: string, directory: string) => Promise<void> | void;
  migrate?: (id: string, from: number, to: number, dataDir: string) => Promise<void> | void;
  down?: (id: string, from: number, to: number, dataDir: string) => Promise<void> | void;
  kernelVersion?: string;
  platform?: string;
  nodeAbi?: number;
  executor?: CommandExecutor;
  registeredChecks?: Record<string, RegisteredCheck>;
  installations?: (id: string) => number;
  deleteCredentials?: (id: string) => void;
  loadTimeoutMs?: number;
  deployment?: DeploymentMode;
  /** When set, start/recover/commit only touch these plugin kinds. */
  managedKinds?: string[];
}
