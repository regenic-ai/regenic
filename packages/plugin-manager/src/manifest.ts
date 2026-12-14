import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PluginError, type Manifest } from "./types";

export async function readManifest(directory: string): Promise<Manifest> {
  const pkgPath = join(directory, "package.json");
  const raw = JSON.parse(await readFile(pkgPath, "utf8")) as {
    name?: string;
    version?: string;
    engines?: { regenic?: unknown };
    regenic?: Record<string, unknown>;
  };
  const regenic = raw.regenic ?? {};
  const extension = await readFile(join(directory, "regenic-extension.json"), "utf8")
    .then((text) => JSON.parse(text) as { id?: string })
    .catch(() => null);
  const id = raw.name || extension?.id;
  if (!id || !raw.version) {
    throw new PluginError("invalid_manifest", "plugin package needs a name and version");
  }
  const kind = typeof regenic.kind === "string"
    ? regenic.kind
    : extension
      ? "app"
      : "connector";
  const contributes = regenic.contributes as { drivers?: string[]; plugins?: unknown[] } | undefined;
  const rollback = regenic.rollback;
  const engines = regenic.engines as { regenic?: unknown } | undefined;
  const engineRange = typeof engines?.regenic === "string"
    ? engines.regenic
    : typeof raw.engines?.regenic === "string"
      ? raw.engines.regenic
      : undefined;
  return {
    id,
    version: raw.version,
    kind,
    dataVersion: typeof regenic.data_version === "number" ? regenic.data_version : 0,
    rollback: rollback === "backup_required" || rollback === "blocked" ? rollback : "safe",
    requirements: regenic.requirements,
    connectorTypes: Array.isArray(contributes?.drivers) ? contributes.drivers : [],
    migrations: typeof regenic.migrations === "string" ? regenic.migrations : undefined,
    activation: Array.isArray(regenic.activation) ? regenic.activation.filter((item): item is string => typeof item === "string") : undefined,
    restart: typeof regenic.restart === "string" ? regenic.restart : undefined,
    engines: engineRange,
    platforms: Array.isArray(regenic.platforms) ? regenic.platforms.filter((item): item is string => typeof item === "string") : undefined,
    nodeAbi: typeof regenic.node_abi === "number" ? regenic.node_abi : undefined,
    children: Array.isArray(contributes?.plugins) ? contributes.plugins.filter((item): item is string => typeof item === "string") : undefined,
    aliases: uniqueStrings([
      ...(Array.isArray(regenic.legacyIds) ? regenic.legacyIds.filter((item): item is string => typeof item === "string") : []),
      ...(Array.isArray(regenic.legacy_ids) ? regenic.legacy_ids.filter((item): item is string => typeof item === "string") : []),
      ...(extension?.id && extension.id !== id ? [extension.id] : []),
    ]).filter((item) => item !== id),
  };
}

/** Connectors and executors cannot take a lighter restart than the kernel. */
export function effectiveRestart(kind: string, declared?: string): string {
  const rank: Record<string, number> = { none: 0, refresh_window: 1, restart_kernel: 2 };
  const fallback = kind === "app" || kind === "theme" || kind === "language" ? "none" : "restart_kernel";
  if (!declared || (rank[declared] ?? 0) <= (rank[fallback] ?? 0)) {
    return fallback;
  }
  return declared;
}

/** Kernel restart is only for connectors and executors, or a change that declares one. */
export function kernelRestartRequired(
  entry: { kind?: string; pending?: { restart?: string } | null } | null | undefined,
): boolean {
  const declared = entry?.pending?.restart;
  if (declared === "none" || declared === "refresh_window") return false;
  if (declared === "restart_kernel") return true;
  const kind = entry?.kind ?? "connector";
  return kind !== "app" && kind !== "theme" && kind !== "language";
}

/**
 * Whether this install should tell the user to restart.
 * A first-time connector/executor that the running kernel already registered
 * does not; an update still waiting in `pending` does.
 */
export function installRestartRequired(
  entry: { kind?: string; pending?: { to?: string; restart?: string } | null } | null | undefined,
  runtime?: {
    status?: string | null;
    connector_types?: readonly string[] | null;
    executors?: readonly string[] | null;
  } | null,
): boolean {
  if (!kernelRestartRequired(entry)) {
    return false;
  }
  if (entry?.pending?.to) {
    return true;
  }
  const loaded = runtime?.status === "loaded"
    && ((runtime.connector_types?.length ?? 0) > 0 || (runtime.executors?.length ?? 0) > 0);
  return !loaded;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((item) => item.trim()).filter(Boolean))];
}
