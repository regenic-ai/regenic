/** A local helper is installed but older than the connector contract. Not a sync failure. */
export const READINESS_GAP_CODE = "helper_outdated";

/** Recheck catalog readiness while sync stays paused for a version gap. */
export const READINESS_GAP_RECHECK_MS = 20_000;

/**
 * Park helper-outdated work until a catalog probe finds a compatible helper.
 * Resume wakes the parked rows; this is not a sync retry interval.
 */
export const READINESS_GAP_PARK_MS = 365 * 24 * 60 * 60 * 1000;

/** @deprecated Use READINESS_GAP_PARK_MS. Kept so older imports still compile. */
export const READINESS_GAP_IDLE_MS = READINESS_GAP_PARK_MS;

export function isReadinessGap(error: unknown): boolean {
  return (
    error != null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === READINESS_GAP_CODE
  );
}
