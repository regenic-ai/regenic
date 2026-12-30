import { projectAccountCapacity, selectAccount, type AccountAvailability, type CapacitySnapshot, type ConnectorInstallation } from "@regenic/domain";

/** Adapters provide scoped, current evidence. Presence of a secret alone is not authorization. */
export interface AccountEvidence {
  authorized: boolean;
  credential_status: "configured" | "missing" | "unknown";
  billing: "included" | "paid";
  priority: number;
  requirements: ReadonlyMap<string, number>;
  snapshots: ReadonlyMap<string, CapacitySnapshot>;
  budget?: AccountAvailability;
  provider_authorization?: "authenticated" | "unauthenticated" | "unknown";
  provider_quotas?: Array<{ kind: string; remaining_percent?: number | null; remaining?: number | null; limit?: number | null; unit?: string; unlimited: boolean; reset_at?: string }>;
}
export type AccountEvidenceReader = (installation: ConnectorInstallation) => Promise<AccountEvidence>;

/** Inventory and hypothetical selection only. The caller enforces the access boundary. */
export async function accountRoutingPreview(orgId: string, installations: readonly ConnectorInstallation[], readEvidence: AccountEvidenceReader) {
  const groups = new Map<string, { item: ConnectorInstallation; evidence: AccountEvidence; availability: AccountAvailability }[]>();
  for (const item of installations) {
    if (item.org_id !== orgId || !item.plugin_id) continue;
    let evidence: AccountEvidence;
    try { evidence = await readEvidence(item); } catch {
      evidence = { authorized: false, credential_status: "unknown", billing: "included", priority: 0, requirements: new Map(), snapshots: new Map() };
    }
    const group = groups.get(item.plugin_id) ?? [];
    group.push({ item, evidence, availability: projectAccountCapacity(evidence.requirements, evidence.snapshots) });
    groups.set(item.plugin_id, group);
  }
  return {
    apps: [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([plugin_id, entries]) => {
      const candidates = entries.filter(({ evidence }) => evidence.authorized).map(({ item, evidence, availability }) => ({
        org_id: item.org_id, account_id: item.id, enabled: item.status === "enabled" && !item.plugin_mark,
        billing: evidence.billing, priority: evidence.priority, availability, budget: evidence.budget,
      }));
      return {
        plugin_id,
        accounts: entries.map(({ item, evidence, availability }) => ({
          installation_id: item.id, status: item.plugin_mark ? "plugin_missing" : item.status,
          credential_status: evidence.credential_status, authorized: evidence.authorized, availability,
          provider_authorization: evidence.provider_authorization ?? "unknown", provider_quotas: evidence.provider_quotas ?? [],
        })).sort((a, b) => a.installation_id.localeCompare(b.installation_id)),
        decision: selectAccount({ org_id: orgId }, candidates),
      };
    }),
  };
}
