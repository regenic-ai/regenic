/** A local helper is installed but older than the connector contract. Not a sync failure. */
export const READINESS_GAP_CODE = "helper_outdated";

/** Pause that connector's sync instead of retrying into another banner. */
export const READINESS_GAP_IDLE_MS = 15 * 60 * 1000;

export function isReadinessGap(error: unknown): boolean {
  return (
    error != null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === READINESS_GAP_CODE
  );
}
