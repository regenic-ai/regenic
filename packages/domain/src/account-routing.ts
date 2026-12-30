export type AccountAvailability = "available" | "unknown" | "blocked";

/** The caller supplies only authorized, capability-compatible bindings. */
export interface AccountCandidate {
  org_id: string;
  account_id: string;
  enabled: boolean;
  priority: number;
  availability: AccountAvailability;
  billing: "included" | "paid";
  /** Mandatory for paid routes, even when unknown soft limits are allowed. */
  budget?: AccountAvailability;
}

export interface AccountRouteRequest {
  org_id: string;
  pinned_account_id?: string;
  allow_paid?: boolean;
  allow_unknown?: boolean;
}

export type AccountDecision =
  | { account_id: string; reason: "pinned" | "ranked" }
  | { reason: "pin_unavailable" | "no_eligible_account" | "invalid_pool" };

function isEligible(candidate: AccountCandidate, request: AccountRouteRequest): boolean {
  if (!candidate.enabled) return false;
  if (candidate.budget !== undefined && candidate.budget !== "available") return false;
  if (candidate.billing === "paid") {
    if (request.allow_paid !== true || candidate.budget !== "available") return false;
  } else if (candidate.billing !== "included") {
    return false;
  }
  return candidate.availability === "available"
    || (candidate.availability === "unknown" && request.allow_unknown === true);
}

function compareAccounts(a: AccountCandidate, b: AccountCandidate): number {
  return Number(a.availability === "unknown") - Number(b.availability === "unknown")
    || Number(a.billing === "paid") - Number(b.billing === "paid")
    || a.priority - b.priority
    || (a.account_id < b.account_id ? -1 : a.account_id > b.account_id ? 1 : 0);
}

export function selectAccount(
  request: AccountRouteRequest,
  candidates: readonly AccountCandidate[],
): AccountDecision {
  const pin = request.pinned_account_id;
  const seen = new Set<string>();
  let best: AccountCandidate | undefined;
  if (!request.org_id.trim()) return { reason: "invalid_pool" };
  for (const candidate of candidates) {
    if (candidate.org_id !== request.org_id) continue;
    const id = candidate.account_id;
    if (!id.trim() || seen.has(id) || !Number.isFinite(candidate.priority)) {
      return { reason: "invalid_pool" };
    }
    seen.add(id);
    if (pin !== undefined && pin !== id) continue;
    if (!isEligible(candidate, request)) continue;
    if (!best || compareAccounts(candidate, best) < 0) best = candidate;
  }
  if (!best) {
    return { reason: pin === undefined ? "no_eligible_account" : "pin_unavailable" };
  }
  return { account_id: best.account_id, reason: pin === undefined ? "ranked" : "pinned" };
}
