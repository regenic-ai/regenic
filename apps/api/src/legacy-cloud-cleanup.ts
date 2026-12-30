import { deleteKeychainSecret, installSecretRef, type ConnectorInstallation } from "@regenic/domain";

/** Remove credentials created by earlier P2 previews when an installation is removed. */
export async function removeLegacyCloudAccount(store: {
  findInstallation(id: string): Promise<ConnectorInstallation | null>;
  getUiPref(org: string, key: string): Promise<string | null | undefined>;
  putUiPref(org: string, key: string, value: string, now: string): Promise<unknown>;
}, org: string, id: string) {
  const installation = await store.findInstallation(id);
  if (!installation || installation.org_id !== org) return;
  const key = `cloud-account.openai.${id}`;
  const binding = await store.getUiPref(org, key);
  if (!binding) return;
  for (const field of ["api-key", "admin-key"]) {
    deleteKeychainSecret(installSecretRef("cloud-openai", id, field));
  }
  await store.putUiPref(org, key, "null", new Date().toISOString());
}
