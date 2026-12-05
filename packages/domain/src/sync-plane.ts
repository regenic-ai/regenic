/**
 * Sync planes do not share a lock.
 * History backfill, attachment download, and an opened conversation each
 * wait only on their own key. The live tail keeps its own in-flight map.
 */
export const SYNC_PLANES = ["history", "media", "open"] as const;

export type SyncPlane = (typeof SYNC_PLANES)[number];

export function syncPlaneLockKey(
  plane: SyncPlane,
  installationId: string,
  streamKey: string,
): string {
  return `${plane}:${installationId}:${streamKey}`;
}

/**
 * One promise chain per plane key. A busy key can be skipped.
 * Callers on different planes never see each other's chain.
 */
export class SyncPlaneGate {
  private readonly locks = new Map<string, Promise<void>>();

  get size(): number {
    return this.locks.size;
  }

  /** True when any plane is already running this stream. */
  busy(installationId: string, streamKey: string): boolean {
    return SYNC_PLANES.some((plane) =>
      this.locks.has(syncPlaneLockKey(plane, installationId, streamKey)),
    );
  }

  run<T>(
    plane: SyncPlane,
    installationId: string,
    streamKey: string,
    work: () => Promise<T>,
    options?: { skipIfBusy?: boolean },
  ): Promise<T | undefined> {
    const lock = syncPlaneLockKey(plane, installationId, streamKey);
    if (options?.skipIfBusy && this.locks.has(lock)) {
      return Promise.resolve(undefined);
    }
    const previous = this.locks.get(lock) ?? Promise.resolve();
    const current = previous.then(work, work);
    const released = current.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(lock, released);
    void released.then(() => {
      if (this.locks.get(lock) === released) {
        this.locks.delete(lock);
      }
    });
    return current;
  }
}
