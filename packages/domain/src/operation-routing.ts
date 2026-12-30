import { projectAccountCapacity, type CapacitySnapshot } from "./account-capacity";
import { selectAccount, type AccountDecision } from "./account-routing";

/** Evidence must be scoped by the caller to the exact operation and account. */
export interface OperationCandidate {
  org_id: string;
  account_id: string;
  enabled: boolean;
  priority: number;
  billing: "included" | "paid";
  permission: "allowed" | "denied" | "unknown";
  quota_mode?: "bounded" | "unlimited";
  requirements: ReadonlyMap<string, number>;
  snapshots: ReadonlyMap<string, CapacitySnapshot>;
  budget?: { remaining: number | null; reserved: number; estimated_cost: number | null };
}

/** Handles model requests, agent tasks and ordinary app actions in the same way. */
export function previewOperation(input: {
  org_id: string;
  pinned_account_id?: string;
  allow_paid?: boolean;
}, candidates: readonly OperationCandidate[]): AccountDecision {
  return selectAccount(input, candidates.filter((item) => item.permission === "allowed").map((item) => {
    const cost = item.budget?.estimated_cost;
    const budget = item.budget && cost !== null && cost !== undefined
      ? !Number.isSafeInteger(cost) || cost < 0 || !Number.isSafeInteger(item.budget.reserved) || item.budget.reserved < 0
        ? "blocked"
        : item.budget.remaining === null ? "unknown"
        : !Number.isSafeInteger(item.budget.remaining) || item.budget.remaining - item.budget.reserved < cost ? "blocked" : "available"
      : "unknown";
    return {
      org_id: item.org_id, account_id: item.account_id, enabled: item.enabled,
      priority: item.priority, billing: item.billing,
      availability: item.quota_mode === "unlimited" && item.requirements.size === 0 ? "available" : projectAccountCapacity(item.requirements, item.snapshots),
      ...(item.billing === "paid" || item.budget ? { budget } : {}),
    };
  }));
}
