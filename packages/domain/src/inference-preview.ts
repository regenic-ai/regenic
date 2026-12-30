import type { InferenceCapacity } from "@regenic/connector-contract";
import { projectAccountCapacity, type CapacitySnapshot } from "./account-capacity";
import { selectAccount, type AccountCandidate, type AccountRouteRequest } from "./account-routing";

export interface InferenceDemand {
  requests: number;
  tokens: number;
  /** User-entered scenario, in the same minor currency units. */
  cost?: number;
  budget?: number;
  reserved?: number;
}

export interface InferenceOption {
  id: string;
  billing: AccountCandidate["billing"];
  capacity: InferenceCapacity;
}

/** Alternatives for one new task. Never add capacities across accounts. */
export function previewInference(
  request: AccountRouteRequest,
  demand: InferenceDemand,
  options: readonly InferenceOption[],
) {
  const candidates: AccountCandidate[] = [];
  const rows = options.map(({ id, billing, capacity }, priority) => {
    const requirements = new Map<string, number>();
    const snapshots = new Map<string, CapacitySnapshot>();
    const { requests, tokens } = capacity;
    if (requests !== "unlimited") {
      requirements.set("requests", demand.requests);
      snapshots.set("requests", { remaining: requests, reserved: 0 });
    }
    if (tokens !== undefined) {
      requirements.set("tokens", demand.tokens);
      snapshots.set("tokens", { remaining: tokens, reserved: 0 });
    }
    const availability = requirements.size ? projectAccountCapacity(requirements, snapshots) : "available";
    const budget = billing === "paid"
      ? demand.cost === undefined ? "unknown" : projectAccountCapacity(
          new Map([["cost", demand.cost]]),
          new Map([["cost", { remaining: demand.budget ?? null, reserved: demand.reserved ?? 0 }]]),
        )
      : undefined;
    if (capacity.access === "allowed") {
      candidates.push({ org_id: request.org_id, account_id: id, enabled: true, priority, billing, availability, budget });
    }
    return { id, billing, access: capacity.access, requests, tokens, availability, budget };
  });
  return { rows, decision: selectAccount(request, candidates) };
}
