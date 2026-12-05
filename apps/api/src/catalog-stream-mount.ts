import {
  asConnectorHost,
  SYNC_CATALOG_STREAM,
  type ConnectorInstallation,
  type SyncDirectoryMember,
} from "@regenic/domain";
import type { ConnectorLiveState } from "./personal-connector-state";

/**
 * Put the last saved directory back into the in-memory connector registry.
 * This does not fetch the directory and does not take a sync-plane lock.
 * The live tail can then poll those streams before anyone opens a chat.
 */
export async function mountKnownCatalogStreams(
  state: Pick<ConnectorLiveState, "runtime" | "drivers" | "maintenanceHold">,
  installation: ConnectorInstallation,
): Promise<void> {
  if (state.maintenanceHold || installation.status !== "enabled") {
    return;
  }
  const driver = state.drivers.get(installation.connector_type);
  if (!driver?.mountCatalogStreams) {
    return;
  }
  const catalog = await state.runtime.requireHost().get("authority")
    .getSyncCatalog(installation.id);
  const members: SyncDirectoryMember[] = [];
  for (const member of catalog.members) {
    const streamKey = member.stream_key.trim();
    if (!streamKey || streamKey === SYNC_CATALOG_STREAM) {
      continue;
    }
    members.push({
      stream_key: streamKey,
      ...(member.thread_id ? { thread_id: member.thread_id } : {}),
      ...(member.label ? { label: member.label } : {}),
      ...(member.kind ? { kind: member.kind } : {}),
    });
  }
  if (members.length === 0) {
    return;
  }
  await driver.mountCatalogStreams(
    installation,
    asConnectorHost(state.runtime.requireHost()),
    process.env,
    members,
  );
}
