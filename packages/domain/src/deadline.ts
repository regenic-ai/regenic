export class DeadlineExceededError extends Error {
  readonly code = "deadline_exceeded";
  readonly timeout_ms: number;

  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = "DeadlineExceededError";
    this.timeout_ms = timeoutMs;
  }
}

/** Soft miss for personal sync — retry later; do not sticky-alert. */
export function isDeadlineExceeded(error: unknown): boolean {
  if (error instanceof DeadlineExceededError) {
    return true;
  }
  if (
    error != null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "deadline_exceeded"
  ) {
    return true;
  }
  return false;
}

/** Another stream/lane already holds the lease — retry later; do not sticky-alert. */
export function isLeaseUnavailable(error: unknown): boolean {
  if (
    error != null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "lease_unavailable"
  ) {
    return true;
  }
  return false;
}

/** Same content hash is already being written — retry later; do not sticky-alert. */
export function isBlobReservationConflict(error: unknown): boolean {
  if (error instanceof Error) {
    if (
      error.name === "BlobReservationConflictError" ||
      error.message.startsWith("Blob reservation is busy or unavailable")
    ) {
      return true;
    }
  }
  return (
    error != null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "blob_reservation_conflict"
  );
}

export function looksLikeBlobReservationConflictMessage(message: string): boolean {
  return message.trim().startsWith("Blob reservation is busy or unavailable");
}

/** Transient sync contention (deadline, lease, or blob write) — never a durable user-facing failure. */
export function isSyncSoftMiss(error: unknown): boolean {
  return isDeadlineExceeded(error) || isLeaseUnavailable(error) || isBlobReservationConflict(error);
}

/** UI defense when only the message survived across the wire. */
export function looksLikeDeadlineExceededMessage(message: string): boolean {
  return /\btimed out after \d+ms\b/i.test(message.trim());
}

export function looksLikeLeaseUnavailableMessage(message: string): boolean {
  const text = message.trim().toLowerCase();
  return (
    text.includes("already leased") ||
    text.includes("already syncing") ||
    text.includes("lease_unavailable")
  );
}

export function looksLikeSyncSoftMissMessage(message: string): boolean {
  return (
    looksLikeDeadlineExceededMessage(message) ||
    looksLikeLeaseUnavailableMessage(message) ||
    looksLikeBlobReservationConflictMessage(message)
  );
}

export const DEFAULT_POLL_TIMEOUT_MS = 20_000;
export const DEFAULT_SYNC_TIMEOUT_MS = 30_000;
/**
 * Ceiling for `probeCatalog` (local CLI / HTTP readiness).
 * Local CLIs such as `dws auth status` often take longer than a couple of
 * seconds to start. A short ceiling leaves the last failure cached, so a
 * connector stays "not installed" after the CLI is present and signed in.
 */
export const DEFAULT_CATALOG_PROBE_TIMEOUT_MS = 8_000;
/** Ceiling for install-form field options (chat lists, etc.). */
export { DEFAULT_CATALOG_OPTIONS_TIMEOUT_MS } from "@regenic/connector-contract";

export function connectorPollTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return clampTimeoutMs(
    env.REGENIC_CONNECTOR_POLL_TIMEOUT_MS,
    DEFAULT_POLL_TIMEOUT_MS,
    1_000,
    120_000,
  );
}

export function connectorSyncTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return clampTimeoutMs(
    env.REGENIC_CONNECTOR_SYNC_TIMEOUT_MS,
    DEFAULT_SYNC_TIMEOUT_MS,
    1_000,
    180_000,
  );
}

export async function withDeadline<T>(
  work: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return work;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Keep racing on `work` so a real failure still rejects. The extra
  // listener only swallows a late rejection after the deadline wins.
  void work.catch(() => undefined);
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new DeadlineExceededError(label, timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function settleIsolated(
  jobs: Array<() => Promise<unknown>>,
  options: {
    timeoutMs?: number;
    label?: (index: number) => string;
  } = {},
): Promise<unknown[]> {
  const errors: unknown[] = [];
  await Promise.all(
    jobs.map((job, index) =>
      withDeadline(
        Promise.resolve().then(job),
        options.timeoutMs ?? 0,
        options.label?.(index) ?? `job ${index}`,
      ).catch((error: unknown) => {
        errors.push(error);
      }),
    ),
  );
  return errors;
}

function clampTimeoutMs(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const value = Number(raw ?? fallback);
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.max(min, Math.min(value, max));
}
