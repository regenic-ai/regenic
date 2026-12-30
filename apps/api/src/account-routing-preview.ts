import type { ConnectorInstallation } from "@regenic/domain";

/** A read-only inventory. No authorization to use a binding is inferred here. */
export function accountRoutingPreview(orgId: string, installations: readonly ConnectorInstallation[]) {
  const groups = new Map<string, { installation_id: string; status: string; availability: "unknown" }[]>();
  for (const item of installations) {
    if (item.org_id !== orgId || !item.plugin_id) continue;
    const accounts = groups.get(item.plugin_id) ?? [];
    accounts.push({
      installation_id: item.id,
      status: item.plugin_mark ? "plugin_missing" : item.status,
      availability: "unknown",
    });
    groups.set(item.plugin_id, accounts);
  }
  return {
    apps: [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([plugin_id, accounts]) => ({
      plugin_id,
      accounts: accounts.sort((a, b) => a.installation_id.localeCompare(b.installation_id)),
    })),
    decision: { reason: "authorization_and_quota_unavailable" as const },
  };
}
