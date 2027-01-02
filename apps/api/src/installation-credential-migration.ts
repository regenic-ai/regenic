import { deleteKeychainSecret, installSecretRef, type ConnectorInstallation } from "@regenic/domain";

/** One-time cleanup for the retired preview. A null marker can still have orphaned secrets. */
interface MigrationStore {
  findInstallation(id: string): Promise<ConnectorInstallation | null>;
  getUiPref(org: string, key: string): Promise<string | null | undefined>;
  putUiPref(org: string, key: string, value: string, now: string): Promise<unknown>;
}

export async function migrateInstallationCredentials(store: MigrationStore, org: string, id: string) {
  const installation = await store.findInstallation(id);
  if (!installation || installation.org_id !== org) return;
  const key = `cloud-account.openai.${id}`;
  const binding = await store.getUiPref(org, key);
  if (!binding || binding === "cleaned") return;
  for (const field of ["api-key", "admin-key"]) {
    deleteKeychainSecret(installSecretRef("cloud-openai", id, field));
  }
  await store.putUiPref(org, key, "cleaned", new Date().toISOString());
}

export async function migrateLegacyCredentials(
  store: MigrationStore & { listInstallations(org: string): Promise<ConnectorInstallation[]> },
  org: string,
) {
  for (const row of await store.listInstallations(org)) {
    // Keep failed migrations retryable at the next boot and before uninstall.
    await migrateInstallationCredentials(store, org, row.id).catch(() => {
      console.warn("Installation credential migration pending");
    });
  }
}
