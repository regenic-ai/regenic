import {
  PLUGIN_MISSING_MARK,
  type AssignInstallationPlugin,
  type ConnectorInstallation,
} from "@regenic/domain";

export interface ConnectorOwner {
  id: string;
  types: readonly string[];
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
  void backfill?.(owners);
}

export function bindInstallationPluginBackfill(fn: PluginBackfill): void {
  backfill = fn;
  if (published) {
    void fn(published);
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
    if (row.plugin_id) {
      continue;
    }
    const plugin_id = pluginIdForType(owners, row.connector_type);
    if (!plugin_id && row.plugin_mark) {
      continue;
    }
    await store.assignInstallationPlugin({
      id: row.id,
      org_id: row.org_id,
      plugin_id: plugin_id ?? null,
      plugin_mark: plugin_id ? null : PLUGIN_MISSING_MARK,
      updated_at: now,
    });
  }
}
