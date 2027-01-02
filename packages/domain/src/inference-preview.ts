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

// Project each provider in its own unit. Manual monetary inputs are USD cents.
// A manual ceiling can narrow a measured budget, never expand it.
function estimate(capacity: InferenceCapacity, demand: InferenceDemand, paid: boolean) {
  const meter = capacity.meter;
  if (!meter && !paid) return undefined;
  const unit = meter?.unit ?? "USD";
  const usd = unit === "USD";
  const rate = meter?.rate;
  const measured = rate == null ? undefined : rate * (meter?.per === "token" ? demand.tokens : demand.requests);
  const manual = usd && paid && demand.cost !== undefined ? demand.cost / 100 : undefined;
  const cost = Math.max(measured ?? 0, manual ?? 0);
  const ceiling = usd && paid && demand.budget !== undefined ? demand.budget / 100 : undefined;
  const remaining = meter?.remaining == null ? ceiling : Math.min(meter.remaining, ceiling ?? Infinity);
  const reserved = paid && usd ? (demand.reserved ?? 0) / 100 : 0;
  const effective = remaining === undefined ? null : Math.max(0, remaining - reserved);
  return {
    unit, cost: cost || null, remaining: effective,
    basis: measured !== undefined && measured >= (manual ?? 0) ? meter!.per : manual ? "manual" : "unknown",
    observed_budget: meter?.remaining != null,
  };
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
    const estimateRow = capacity.access === "allowed" ? estimate(capacity, demand, billing === "paid") : undefined;
    const budget = billing === "paid" || capacity.meter
      ? meterBudget(estimateRow, billing === "included" && capacity.meter?.rate === 0)
      : undefined;
    if (capacity.access === "allowed") {
      candidates.push({ org_id: request.org_id, account_id: id, enabled: true, priority, billing, availability, budget });
    }
    return { id, billing, access: capacity.access, requests, tokens, availability, budget, estimate: estimateRow };
  });
  return { rows, decision: selectAccount(request, candidates) };
}

function meterBudget(row: ReturnType<typeof estimate>, free: boolean) {
  if (free) return "available";
  if (row?.remaining === 0) return "blocked";
  if (!row || row.remaining === null || !row.cost) return "unknown";
  // Keep fractional prices out of the integer P1 ledger.
  // Remove floating-point noise at exact micro-unit boundaries before
  // rounding cost up and spendable funds down.
  function micro(value: number) {
    const scaled = value * 1_000_000;
    const nearest = Math.round(scaled);
    return Math.abs(scaled - nearest) < 1e-8 && nearest > 0 ? nearest : scaled;
  }
  return projectAccountCapacity(
    new Map([["cost", Math.ceil(micro(row.cost))]]),
    new Map([["cost", { remaining: Math.floor(micro(row.remaining)), reserved: 0 }]]),
  );
}
