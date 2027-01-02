import type { AccountAvailability } from "./account-routing";

/** One canonical, tenant-scoped bucket in its own integer units. */
export interface CapacitySnapshot {
  remaining: number | null;
  reserved: number;
}

/**
 * Read-only projection. Each requirement is the total demand for one bucket.
 * A missing observation is unknown. A known blocker dominates any unknown.
 * Durable admission must recheck these limits atomically before dispatch.
 */
export function projectAccountCapacity(
  requirements: ReadonlyMap<string, number>,
  snapshots: ReadonlyMap<string, CapacitySnapshot>,
): AccountAvailability {
  if (!requirements.size) return "unknown";
  let result: AccountAvailability = "available";
  for (const [key, demand] of requirements) {
    if (!key.trim() || !Number.isSafeInteger(demand) || demand <= 0) return "blocked";
    const snapshot = snapshots.get(key);
    if (!snapshot) {
      result = "unknown";
      continue;
    }
    const { remaining, reserved } = snapshot;
    if (!Number.isSafeInteger(reserved) || reserved < 0) return "blocked";
    if (remaining === null) {
      result = "unknown";
    } else if (!Number.isSafeInteger(remaining) || remaining - reserved < demand) {
      return "blocked";
    }
  }
  return result;
}
