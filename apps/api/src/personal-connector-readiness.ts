import {
  READINESS_GAP_PARK_MS,
  READINESS_GAP_RECHECK_MS,
  matchesCatalogFieldWhen,
  type DriverCatalogPrerequisite,
  type ConnectorCatalogServiceState,
  type ConnectorInstallation,
  type ConnectorRuntimeStore,
} from "@regenic/domain";
import type { ConnectorDueWorkState as ConnectorState } from "./personal-connector-state";

export function catalogHasOutdatedHelper(
  services: Record<string, ConnectorCatalogServiceState> | undefined,
  prerequisites: readonly DriverCatalogPrerequisite[] = [],
  config: Record<string, unknown> = {},
): boolean {
  return Object.entries(services ?? {}).some(([key, service]) => {
    if (service.phase !== "outdated") return false;
    const when = prerequisites.find((item) => item.key === key)?.visible_when;
    // Only exclude a helper when the saved configuration explicitly selects another transport.
    return !when || config[when.field] == null || matchesCatalogFieldWhen(when, config);
  });
}

export function readinessParkUntil(now: string): string {
  return new Date(Date.parse(now) + READINESS_GAP_PARK_MS).toISOString();
}

export function pauseInstallationForReadiness(
  state: ConnectorState,
  installationId: string,
  now = Date.now(),
): void {
  state.readinessPaused.set(installationId, { probedAt: now });
}

export async function resumeInstallationReadiness(
  state: ConnectorState,
  store: ConnectorRuntimeStore,
  installationId: string,
  now = new Date().toISOString(),
): Promise<void> {
  state.readinessPaused.delete(installationId);
  const identities = await store.listUnassignedSyncWorkIdentities({
    installation_id: installationId,
  });
  const streamKeys = [...new Set(identities.map((item) => item.stream_key))];
  if (streamKeys.length === 0) {
    return;
  }
  await store.wakeUnassignedSyncWork({
    installation_id: installationId,
    stream_keys: streamKeys,
    now,
  });
}

export async function refreshReadinessPauses(
  state: ConnectorState,
  store: ConnectorRuntimeStore,
  now = Date.now(),
): Promise<void> {
  if (state.readinessPaused.size === 0) {
    return;
  }
  const installations = await store.listInstallations(state.runtime.orgId());
  const byId = new Map(installations.map((installation) => [installation.id, installation]));
  for (const installationId of [...state.readinessPaused.keys()]) {
    const paused = state.readinessPaused.get(installationId);
    if (!paused) continue;
    if (now - paused.probedAt < READINESS_GAP_RECHECK_MS) {
      continue;
    }
    const installation = byId.get(installationId);
    if (!installation) {
      state.readinessPaused.delete(installationId);
      continue;
    }
    const ready = await helperReadyAfterUpgrade(state, installation);
    state.readinessPaused.set(installationId, { probedAt: now });
    if (ready) {
      await resumeInstallationReadiness(
        state,
        store,
        installationId,
        new Date(now).toISOString(),
      );
    }
  }
}

async function helperReadyAfterUpgrade(
  state: ConnectorState,
  installation: ConnectorInstallation,
): Promise<boolean> {
  const driver = state.drivers.get(installation.connector_type);
  if (!driver?.probeCatalog) {
    return true;
  }
  try {
    const probe = await driver.probeCatalog({
      env: process.env,
      installations: [installation],
    });
    const catalog = driver.installCatalog?.({ env: process.env });
    return !catalogHasOutdatedHelper(probe.services, catalog?.prerequisites, installation.config);
  } catch {
    return false;
  }
}
