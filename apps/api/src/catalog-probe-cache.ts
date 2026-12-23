import type {
  ConnectorCatalogServiceState,
  ConnectorInstallation,
  CopyRef,
} from "@regenic/domain";

export const CATALOG_PROBE_TTL_MS = 20_000;

export interface CatalogProbeSnapshot {
  services: Record<string, ConnectorCatalogServiceState>;
  field_options: Record<
    string,
    Record<string, { value: string; label: CopyRef }[]>
  >;
  at: number;
}

export interface CatalogProbeSource {
  probeCatalog(
    env?: NodeJS.ProcessEnv,
    installations?: readonly ConnectorInstallation[],
  ): Promise<{
    services: CatalogProbeSnapshot["services"];
    field_options: CatalogProbeSnapshot["field_options"];
  }>;
}

function emptySnapshot(): CatalogProbeSnapshot {
  return { services: {}, field_options: {}, at: 0 };
}

function installationProbeKey(
  installations: readonly ConnectorInstallation[] = [],
): string {
  return installations
    .map((installation) =>
      [
        installation.id,
        installation.connector_type,
        installation.status,
        String(installation.config?.base_url ?? ""),
        String(installation.config?.transport ?? ""),
      ].join(":"),
    )
    .sort()
    .join("|");
}

/**
 * Last-known catalog readiness. GET /v1/me/engine never awaits a live probe.
 */
export class CatalogProbeCache {
  private snapshot: CatalogProbeSnapshot = emptySnapshot();
  private inflight: Promise<void> | null = null;
  private installationKey = "";

  peek(): CatalogProbeSnapshot {
    return this.snapshot;
  }

  schedule(
    drivers: CatalogProbeSource,
    env: NodeJS.ProcessEnv = process.env,
    now: () => number = Date.now,
    installations: readonly ConnectorInstallation[] = [],
  ): void {
    const nextKey = installationProbeKey(installations);
    const stale =
      this.snapshot.at === 0 ||
      now() - this.snapshot.at >= CATALOG_PROBE_TTL_MS ||
      nextKey !== this.installationKey;
    if (!stale || this.inflight) {
      return;
    }
    this.installationKey = nextKey;
    this.inflight = Promise.resolve()
      .then(() => drivers.probeCatalog(env, installations))
      .then((probed) => {
        this.snapshot = {
          services: { ...this.snapshot.services, ...(probed.services ?? {}) },
          field_options: {
            ...this.snapshot.field_options,
            ...(probed.field_options ?? {}),
          },
          at: now(),
        };
      })
      .catch(() => {
        this.snapshot = { ...this.snapshot, at: now() };
      })
      .finally(() => {
        this.inflight = null;
      });
  }
}
