import { createHash } from "node:crypto";

export type AutoUpdatePolicy = "off" | "prompt" | "no_restart" | "all";

export interface ManagedRelease {
  version: string;
  kind?: string;
  data_version?: number | null;
  rollback?: "safe" | "backup_required" | "blocked";
  restart?: string | null;
  permissions?: string[];
  plugin_dependencies?: string[];
  registry?: string | null;
}

export interface AutoUpdateDecision {
  install: boolean;
  reason: string | null;
}

/** Whether an automatic update may be installed. Authoritative manifests only notify. */
export function autoUpdateDecision(
  current: ManagedRelease,
  next: ManagedRelease,
  options: { policy: AutoUpdatePolicy; authoritative?: boolean },
): AutoUpdateDecision {
  if (options.policy === "off" || options.policy === "prompt" || options.authoritative) {
    return { install: false, reason: "仅提示" };
  }
  if (next.rollback === "blocked" || next.rollback === "backup_required") {
    return { install: false, reason: "需要手动确认回滚方式" };
  }
  if (next.data_version != null && next.data_version !== (current.data_version ?? 0)) {
    return { install: false, reason: "会转换数据" };
  }
  const added = permissionAdditions(current.permissions ?? [], next.permissions ?? []);
  if (added.length > 0) {
    return { install: false, reason: `新增权限：${added.map(permissionLabel).join("、")}` };
  }
  const dependencies = next.plugin_dependencies ?? [];
  if (dependencies.length > 0) {
    return { install: false, reason: "新增了未安装的插件依赖" };
  }
  if (options.policy === "no_restart" && next.restart === "restart_kernel") {
    return { install: false, reason: "需要重启内核" };
  }
  if (next.kind && current.kind && next.kind !== current.kind) {
    return { install: false, reason: "插件类型变了" };
  }
  if (next.registry && current.registry && next.registry !== current.registry) {
    return { install: false, reason: `来源将从 ${current.registry} 变为 ${next.registry}` };
  }
  return { install: true, reason: null };
}

export function permissionAdditions(current: string[], next: string[]): string[] {
  const owned = new Set(current);
  return next.filter((item) => !owned.has(item));
}

export function permissionLabel(permission: string): string {
  if (permission === "secrets") return "读取账号凭据";
  if (permission === "filesystem") return "声明，未强制";
  if (permission === "events:write") return "写入消息、发送回复";
  return permission;
}

/** Locked packages are fetched only from the registry recorded in the lock. */
export function lockedRegistry(registry: string | null | undefined, fallback: string[]): string[] {
  if (!registry) return fallback;
  return [registry];
}

export function hashText(value: string): string {
  return `sha512-${createHash("sha512").update(value).digest("base64")}`;
}

/** A tampered dependency lock does not match the recorded digest. */
export function dependencyLockMatches(lockText: string, expected: string | null): boolean {
  if (!expected) return true;
  return hashText(lockText) === expected;
}

export interface ManifestModeFile {
  format?: number;
  mode?: "record" | "authoritative";
  source?: { type: "file" | "url"; path?: string; url?: string } | null;
  diverged?: boolean;
  plugins?: Record<string, unknown>;
  lock?: Record<string, unknown>;
}

/** Importing "以清单为准" remembers the external file across restarts. */
export function authoritativeManifest(sourcePath: string, plugins: Record<string, unknown>, lock: Record<string, unknown>): ManifestModeFile {
  return {
    format: 1,
    mode: "authoritative",
    source: { type: "file", path: sourcePath },
    plugins,
    lock,
  };
}

/** An in-app install under an authoritative manifest rewrites only the local copy. */
export function noteLocalDivergence(manifest: ManifestModeFile): ManifestModeFile {
  return { ...manifest, diverged: true };
}

export interface InstalledReleaseRecord {
  id: string;
  version: string;
  integrity: string;
  registry: string | null;
  deps_integrity?: string | null;
}

/** Record mode remembers the installed version, registry, and integrity. */
export function recordInstalledRelease(manifest: ManifestModeFile, install: InstalledReleaseRecord): ManifestModeFile {
  if (manifest.mode === "authoritative") return manifest;
  const plugins = { ...(manifest.plugins ?? {}) };
  const previous = plugins[install.id];
  const enabled = previous !== null && typeof previous === "object" && "enabled" in previous
    ? (previous as { enabled?: boolean }).enabled !== false
    : true;
  plugins[install.id] = { version: install.version, enabled };
  const lock = { ...(manifest.lock ?? {}) };
  lock[install.id] = {
    version: install.version,
    registry: install.registry,
    integrity: install.integrity,
    deps_integrity: install.deps_integrity ?? null,
  };
  return {
    ...manifest,
    format: manifest.format ?? 1,
    mode: manifest.mode ?? "record",
    plugins,
    lock,
  };
}

export const DIVERGENCE_NOTICE = "本机与清单来源不一致，请同步回清单来源";

/** A manual update lists new permissions and keeps the current version until confirmed. */
export function manualUpdate(current: ManagedRelease, next: ManagedRelease, confirmed: boolean): { version: string; added: string[] } {
  const added = permissionAdditions(current.permissions ?? [], next.permissions ?? []).map(permissionLabel);
  if (added.length > 0 && !confirmed) return { version: current.version, added };
  return { version: next.version, added };
}
