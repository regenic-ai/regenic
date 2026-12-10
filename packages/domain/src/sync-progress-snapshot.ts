import type { SyncCatalogMember, SyncPhaseHead } from "./sync-contracts";
import {
  emptySyncProgress,
  scopeSyncCatalogMembers,
  summarizeSyncProgress,
  type SyncProgressView,
  withoutHiddenThreads,
} from "./sync-progress";

/** Aggregated sync counters without loading full member rows on read paths. */
export interface SyncProgressCounts {
  catalog_members: number;
  catalog_complete: boolean;
  catalog_scanning: boolean;
  unseeded: number;
  seeded: number;
  backfilling: number;
  media_pending: number;
  bootstrap_pending: number;
  steady: number;
}

export interface SyncProgressSnapshot {
  installation_id: string;
  updated_at: string;
  counts: SyncProgressCounts;
  progress: SyncProgressView;
}

export function emptySyncProgressCounts(): SyncProgressCounts {
  return {
    catalog_members: 0,
    catalog_complete: false,
    catalog_scanning: false,
    unseeded: 0,
    seeded: 0,
    backfilling: 0,
    media_pending: 0,
    bootstrap_pending: 0,
    steady: 0,
  };
}

export function syncProgressViewFromCounts(
  counts: SyncProgressCounts,
): SyncProgressView {
  return {
    discovered: counts.catalog_members,
    seeded: counts.seeded,
    unseeded: counts.unseeded,
    backfilling: counts.backfilling,
    media_pending: counts.media_pending,
    catalog_complete: counts.catalog_complete,
    catalog_scanning: counts.catalog_scanning,
    bootstrap_pending: counts.bootstrap_pending,
    steady: counts.steady,
  };
}

export function countSyncProgress(
  members: readonly SyncCatalogMember[],
  states: readonly SyncPhaseHead[],
  catalogComplete: boolean,
  catalogScanning = false,
): SyncProgressCounts {
  const progress = summarizeSyncProgress(
    {
      members: [...members],
      catalog:
        catalogComplete && members[0]
          ? {
              installation_id: members[0].installation_id,
              complete: true,
              generation: 0,
              updated_at: "",
            }
          : null,
    },
    states,
  );
  return {
    catalog_members: progress.discovered,
    catalog_complete: catalogComplete,
    catalog_scanning: catalogScanning,
    unseeded: progress.unseeded,
    seeded: progress.seeded,
    backfilling: progress.backfilling,
    media_pending: progress.media_pending,
    bootstrap_pending: progress.bootstrap_pending,
    steady: progress.steady,
  };
}

export function buildSyncProgressSnapshot(input: {
  installation_id: string;
  members: readonly SyncCatalogMember[];
  states: readonly SyncPhaseHead[];
  catalog_complete: boolean;
  catalog_scanning?: boolean;
  mountedStreamKeys?: ReadonlySet<string>;
  fallbackMembers?: readonly SyncCatalogMember[];
  hiddenThreadIds?: ReadonlySet<string>;
  now?: () => string;
}): SyncProgressSnapshot | null {
  const visible = withoutHiddenThreads(input.members, input.hiddenThreadIds);
  const members = input.mountedStreamKeys
    ? scopeSyncCatalogMembers(
        visible,
        input.mountedStreamKeys,
        withoutHiddenThreads(input.fallbackMembers ?? [], input.hiddenThreadIds),
      )
    : visible;
  if (members.length === 0 && !input.catalog_complete) {
    return null;
  }
  const counts = countSyncProgress(
    members,
    input.states,
    input.catalog_complete,
    input.catalog_scanning === true,
  );
  return {
    installation_id: input.installation_id,
    updated_at: (input.now ?? (() => new Date().toISOString()))(),
    counts,
    progress: syncProgressViewFromCounts(counts),
  };
}

/** In-memory sync progress cache refreshed by sync ticks, not by read paths. */
export class SyncProgressSnapshotStore {
  private readonly snapshots = new Map<string, SyncProgressSnapshot>();

  publish(snapshot: SyncProgressSnapshot): SyncProgressSnapshot {
    this.snapshots.set(snapshot.installation_id, snapshot);
    return snapshot;
  }

  peek(installationId: string): SyncProgressSnapshot | null {
    return this.snapshots.get(installationId) ?? null;
  }

  peekProgress(installationId: string): SyncProgressView | null {
    return this.snapshots.get(installationId)?.progress ?? null;
  }

  list(): SyncProgressSnapshot[] {
    return [...this.snapshots.values()];
  }

  clear(installationId?: string): void {
    if (installationId) {
      this.snapshots.delete(installationId);
      return;
    }
    this.snapshots.clear();
  }
}
