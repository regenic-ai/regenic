import { previewOperation, type ConnectorInstallation, type OperationCandidate } from "@regenic/domain";
import type { OperationPreviewEvidence } from "@regenic/connector-contract";

/** Composition supplies adapters. This module owns filtering and policy invocation. */
export async function previewInstallationOperations<T>(input: {
  org_id: string;
  plugin_id: string;
  operation: string;
  allow_paid: boolean;
  now?: () => number;
  installations: readonly ConnectorInstallation[];
  readEvidence: (installation: ConnectorInstallation, operation: string) => Promise<OperationPreviewEvidence | undefined>;
  readObservation?: (installation: ConnectorInstallation, operation: string) => Promise<T | undefined>;
}) {
  const rows = input.installations.filter((row) => row.org_id === input.org_id && row.plugin_id === input.plugin_id);
  const observations: Array<{ installation_id: string; detail: T }> = [];
  const candidates: OperationCandidate[] = [];
  const reasons = new Map<string, "disabled" | "evidence_unavailable" | "permission_denied" | "policy_blocked" | "eligible">();
  // Sequential reads keep account-provider calls bounded without a global scheduler.
  for (const row of rows) {
    const enabled = row.status === "enabled" && !row.plugin_mark;
    let evidence: OperationPreviewEvidence | undefined;
    if (enabled) {
      try { evidence = await input.readEvidence(row, input.operation); } catch { /* unknown */ }
      try {
        const detail = await input.readObservation?.(row, input.operation);
        if (detail !== undefined) observations.push({ installation_id: row.id, detail });
      } catch { /* Observation availability does not change operation permission. */ }
    }
    const requirements = new Map<string, number>();
    const snapshots = new Map<string, { remaining: number | null; reserved: number }>();
    const observed = Date.parse(evidence?.observed_at ?? "");
    const expires = Date.parse(evidence?.expires_at ?? "");
    const now = (input.now ?? Date.now)();
    let valid = Number.isFinite(now) && Number.isFinite(observed) && Number.isFinite(expires)
      && observed <= now && expires > now && expires > observed
      && (evidence?.billing === "included" || evidence?.billing === "paid")
      && (evidence?.quota_mode === undefined || evidence.quota_mode === "bounded" || evidence.quota_mode === "unlimited")
      && Array.isArray(evidence?.requirements) && evidence.requirements.length <= 32
      && (evidence.requirements.length > 0 || evidence.quota_mode === "unlimited");
    for (const bucket of valid ? evidence!.requirements : []) {
      if (!bucket || typeof bucket.key !== "string" || !bucket.key.trim() || requirements.has(bucket.key)) { valid = false; break; }
      requirements.set(bucket.key, bucket.demand);
      snapshots.set(bucket.key, { remaining: bucket.remaining, reserved: bucket.reserved });
    }
    if (!enabled) reasons.set(row.id, "disabled");
    else if (!valid) reasons.set(row.id, "evidence_unavailable");
    else if (evidence?.permission !== "allowed") reasons.set(row.id, evidence?.permission === "denied" ? "permission_denied" : "evidence_unavailable");
    candidates.push({
      org_id: row.org_id, account_id: row.id, enabled, priority: 0,
      billing: evidence?.billing === "included" ? "included" : "paid",
      permission: valid && evidence?.permission === "allowed" ? "allowed" : "unknown",
      quota_mode: evidence?.quota_mode, requirements, snapshots, budget: evidence?.budget,
    });
  }
  const assessments = candidates.map((candidate) => {
    const reason = reasons.get(candidate.account_id) ??
      ("account_id" in previewOperation({ org_id: input.org_id, allow_paid: input.allow_paid }, [candidate]) ? "eligible" : "policy_blocked");
    return { installation_id: candidate.account_id, reason };
  });
  return { operation: input.operation, decision: previewOperation({ org_id: input.org_id, allow_paid: input.allow_paid }, candidates), observations, assessments };
}
