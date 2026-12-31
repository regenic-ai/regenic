import type { ConnectionObservation } from "@regenic/connector-contract";

/** Allowlist display data only. Never forward provider payloads or identifiers. */
export function connectionObservationView(observation?: ConnectionObservation): ConnectionObservation {
  const quotas = (Array.isArray(observation?.quotas) ? observation.quotas : []).slice(0, 20).flatMap((quota) => {
    if (!quota || typeof quota.kind !== "string" || !/^[a-zA-Z0-9_.-]{1,80}$/.test(quota.kind) || typeof quota.unlimited !== "boolean") return [];
    if (quota.remaining_percent !== undefined && quota.remaining_percent !== null && (typeof quota.remaining_percent !== "number" || !Number.isFinite(quota.remaining_percent) || quota.remaining_percent < 0 || quota.remaining_percent > 100)) return [];
    if ([quota.remaining, quota.limit].some((value) => value !== undefined && value !== null && (!Number.isSafeInteger(value) || value < 0))) return [];
    if (quota.unit !== undefined && (typeof quota.unit !== "string" || !/^[a-zA-Z0-9_.-]{1,40}$/.test(quota.unit))) return [];
    return [{ kind: quota.kind, unlimited: quota.unlimited,
      ...(typeof quota.remaining_decimal === "string" && quota.remaining_decimal.length <= 80 &&
        /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(quota.remaining_decimal)
        ? { remaining_decimal: quota.remaining_decimal } : {}),
      ...(quota.scope === "agent_start" ? { scope: "agent_start" as const } : {}),
      ...(quota.remaining_percent !== undefined ? { remaining_percent: quota.remaining_percent } : {}),
      ...(quota.remaining !== undefined ? { remaining: quota.remaining } : {}),
      ...(quota.limit !== undefined ? { limit: quota.limit } : {}),
      ...(quota.unit ? { unit: quota.unit } : {}),
      ...(quota.reset_at && !Number.isNaN(Date.parse(quota.reset_at)) ? { reset_at: new Date(quota.reset_at).toISOString() } : {}) }];
  });
  return {
    authorization: observation?.authorization === "authenticated" || observation?.authorization === "unauthenticated" ? observation.authorization : "unknown",
    ...(typeof observation?.agent_retry_at === "string" && Number.isFinite(Date.parse(observation.agent_retry_at))
      ? { agent_retry_at: new Date(observation.agent_retry_at).toISOString() } : {}),
    quotas,
  };
}
