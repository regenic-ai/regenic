import {
  PLUGIN_MISSING_MARK,
  type AssignInstallationPlugin,
  type ConnectorInstallation,
} from "@regenic/domain";
import { identityKeys } from "@regenic/plugin-manager";

export interface ConnectorOwner {
  id: string;
  types: readonly string[];
  aliases?: readonly string[];
}

type PluginBackfill = (owners: readonly ConnectorOwner[]) => Promise<void>;

let published: readonly ConnectorOwner[] | undefined;
let backfill: PluginBackfill | undefined;

export function ownersFromInventory(
  items: readonly {
    package_name: string | null;
    spec?: string;
    origin?: string;
    drivers: readonly string[];
    status: string;
  }[],
): ConnectorOwner[] {
  const owners: ConnectorOwner[] = [];
  for (const item of items) {
    if (item.status === "failed" || item.drivers.length === 0) {
      continue;
    }
    const id = item.package_name?.trim()
      || (item.origin === "first_party" ? item.spec?.trim() : "")
      || "";
    if (!id) {
      continue;
    }
    owners.push({ id, types: item.drivers });
  }
  return owners;
}

/** The one loaded plugin that registered this connector type. */
export function pluginIdForType(
  owners: readonly ConnectorOwner[],
  connectorType: string,
): string | undefined {
  const matches = owners.filter((owner) => owner.types.includes(connectorType));
  return matches.length === 1 ? matches[0]!.id : undefined;
}

export function currentConnectorOwners(): readonly ConnectorOwner[] {
  return published ?? [];
}

/** Called after the kernel has scanned plugins. Empty means the scan finished with no owners. */
export function publishConnectorOwners(owners: readonly ConnectorOwner[]): void {
  published = owners;
  void backfill?.(owners).catch((error: unknown) => {
    if (storeClearInProgress(error)) return;
    console.error("connector owner backfill failed", error);
  });
}

export function bindInstallationPluginBackfill(fn: PluginBackfill): void {
  backfill = fn;
  if (published) {
    void fn(published).catch((error: unknown) => {
      if (storeClearInProgress(error)) return;
      console.error("connector owner backfill failed", error);
    });
  }
}

export function pluginIdForNewInstallation(
  connectorType: string,
  owners: readonly ConnectorOwner[] = currentConnectorOwners(),
): string | undefined {
  return pluginIdForType(owners, connectorType);
}

export function installationSyncAllowed(
  installation: Pick<ConnectorInstallation, "plugin_mark">,
): boolean {
  return installation.plugin_mark !== PLUGIN_MISSING_MARK;
}

export async function backfillInstallationPlugins(
  store: {
    listInstallations(orgId: string): Promise<ConnectorInstallation[]>;
    assignInstallationPlugin(input: AssignInstallationPlugin): Promise<ConnectorInstallation | null>;
  },
  orgId: string,
  owners: readonly ConnectorOwner[],
  now: string,
): Promise<void> {
  const rows = await store.listInstallations(orgId);
  for (const row of rows) {
    const ownerId = pluginIdForType(owners, row.connector_type);
    const owner = owners.find((item) => item.id === ownerId);
    const known = owner ? identityKeys({ id: owner.id, aliases: owner.aliases }) : [];
    if (row.plugin_id && ownerId && known.includes(row.plugin_id) && row.plugin_id !== ownerId) {
      if (!await assignOwner(store, {
        id: row.id,
        org_id: row.org_id,
        plugin_id: ownerId,
        previous_plugin_id: row.plugin_id,
        plugin_mark: null,
        updated_at: now,
      })) return;
      continue;
    }
    if (row.plugin_id) {
      continue;
    }
    if (!ownerId && row.plugin_mark) {
      continue;
    }
    if (!await assignOwner(store, {
      id: row.id,
      org_id: row.org_id,
      plugin_id: ownerId ?? null,
      plugin_mark: ownerId ? null : PLUGIN_MISSING_MARK,
      updated_at: now,
    })) return;
  }
}

/** A clear already won. Leave the remaining rows for the next scan. */
async function assignOwner(
  store: {
    assignInstallationPlugin(input: AssignInstallationPlugin): Promise<ConnectorInstallation | null>;
  },
  input: AssignInstallationPlugin,
): Promise<boolean> {
  try {
    await store.assignInstallationPlugin(input);
    return true;
  } catch (error) {
    if (storeClearInProgress(error)) return false;
    throw error;
  }
}

function storeClearInProgress(error: unknown): boolean {
  return error instanceof Error && error.message === "Store clear is in progress";
}
