import { projectAccountCapacity } from "./account-capacity";

/** The adapter supplies one canonical key per billing scope, metric and model.
 * Aliases of the same billing account must use the same key. Times are epoch ms. */
export interface QuotaDemand {
  bucket: string;
  window_end: number;
  limit: number;
  amount: number;
}

export interface QuotaKey {
  org_id: string;
  operation_id: string;
}

export type QuotaCommand = QuotaKey & (
  | { action: "reserve"; demands: readonly QuotaDemand[] }
  | { action: "dispatch" | "cancel" }
  | { action: "settle"; usage: readonly { bucket: string; actual: number }[] }
);

export interface QuotaOperation extends QuotaKey {
  status: "reserved" | "blocked" | "dispatched" | "cancelled" | "settled";
  demands: (QuotaDemand & { actual?: number })[];
}

/** Optional accounting port. No message, connector or executor depends on it. */
export interface QuotaLedger {
  getQuotaOperation(key: QuotaKey): Promise<QuotaOperation | null>;
  /** Only a changed dispatch grants permission to start work. */
  applyQuota(command: QuotaCommand): Promise<{ operation: QuotaOperation; changed: boolean }>;
}

export interface QuotaTotals {
  window_end: number;
  limit: number;
  spent: number;
  reserved: number;
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid or conflicting quota operation");
}

function units(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validId(value: string) {
  return typeof value === "string" && value.trim() && !value.includes("\0");
}

/** The store reads totals and persists the result under the same write lock. */
export function applyQuotaCommand(
  command: QuotaCommand,
  prior: QuotaOperation | null,
  totals: ReadonlyMap<string, QuotaTotals>,
  now: number,
): QuotaOperation {
  const { org_id, operation_id } = command;
  check(validId(org_id) && validId(operation_id));
  if (prior) check(prior.org_id === org_id && prior.operation_id === operation_id);
  if (command.action === "reserve") {
    const demands = command.demands.map(({ bucket, window_end, limit, amount }) => {
      check(validId(bucket) && units(window_end) && units(limit) && units(amount) && amount > 0);
      return { bucket, window_end, limit, amount };
    }).sort((a, b) => a.bucket < b.bucket ? -1 : a.bucket > b.bucket ? 1 : 0);
    const needs = new Map(demands.map(d => [d.bucket, d.amount]));
    check(needs.size && needs.size === demands.length);
    if (prior) {
      check(prior.demands.length === demands.length && demands.every((d, i) => {
        const p = prior.demands[i];
        return d.bucket === p.bucket && d.window_end === p.window_end &&
          d.limit === p.limit && d.amount === p.amount;
      }));
      return prior;
    }
    const capacities = new Map(demands.map(d => {
      const used = totals.get(d.bucket);
      check(d.window_end > now && (!used || (used.limit === d.limit && used.window_end === d.window_end)));
      return [d.bucket, { remaining: d.limit - (used?.spent ?? 0), reserved: used?.reserved ?? 0 }];
    }));
    const allowed = projectAccountCapacity(needs, capacities) === "available";
    return { org_id, operation_id, demands, status: allowed ? "reserved" : "blocked" };
  }
  check(prior);
  if (command.action === "cancel") {
    if (prior.status === "cancelled") return prior;
    check(prior.status === "reserved");
    return { ...prior, status: "cancelled" };
  }
  if (command.action === "dispatch") {
    if (prior.status === "dispatched") return prior;
    check(prior.status === "reserved" && prior.demands.every(d => d.window_end > now));
    return { ...prior, status: "dispatched" };
  }
  check(command.action === "settle" && (prior.status === "dispatched" || prior.status === "settled"));
  const usage = new Map(command.usage.map(item => [item.bucket, item.actual]));
  check(usage.size === command.usage.length && usage.size === prior.demands.length);
  const demands = prior.demands.map(d => {
    const actual = usage.get(d.bucket);
    check(actual !== undefined && units(actual) && (d.actual === undefined || d.actual === actual));
    return { ...d, actual };
  });
  return prior.status === "settled" ? prior : { ...prior, status: "settled", demands };
}
