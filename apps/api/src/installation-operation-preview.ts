import { previewOperation, type ConnectorInstallation, type OperationCandidate } from "@regenic/domain";
import type { OperationPreviewEvidence } from "@regenic/connector-contract";

/** Composition supplies adapters. This module owns filtering and policy invocation. */
export async function previewInstallationOperations<T>(input: {
  org_id: string;
  plugin_id: string;
  operation: string;
  allow_paid: boolean;
  installations: readonly ConnectorInstallation[];
  readEvidence: (installation: ConnectorInstallation, operation: string) => Promise<OperationPreviewEvidence | undefined>;
  readObservation?: (installation: ConnectorInstallation, operation: string) => Promise<T | undefined>;
}) {
  const rows = input.installations.filter((row) => row.org_id === input.org_id && row.plugin_id === input.plugin_id);
  const observations: Array<{ installation_id: string; detail: T }> = [];
  const candidates: OperationCandidate[] = [];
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
    let valid = Array.isArray(evidence?.requirements) && evidence.requirements.length > 0 && evidence.requirements.length <= 32;
    for (const bucket of valid ? evidence!.requirements : []) {
      if (!bucket || typeof bucket.key !== "string" || !bucket.key.trim() || requirements.has(bucket.key)) { valid = false; break; }
      requirements.set(bucket.key, bucket.demand);
      snapshots.set(bucket.key, { remaining: bucket.remaining, reserved: bucket.reserved });
    }
    candidates.push({
      org_id: row.org_id, account_id: row.id, enabled, priority: 0,
      billing: evidence?.billing === "included" ? "included" : "paid",
      permission: valid && evidence?.permission === "allowed" ? "allowed" : "unknown",
      requirements, snapshots, budget: evidence?.budget,
    });
  }
  return { operation: input.operation, decision: previewOperation({ org_id: input.org_id, allow_paid: input.allow_paid }, candidates), observations };
}
