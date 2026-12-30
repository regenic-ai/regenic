import { deleteKeychainSecret, installSecretRef, type ConnectorInstallation } from "@regenic/domain";

/** Remove credentials created by earlier P2 previews when an installation is removed. */
export async function removeLegacyCloudAccount(store: {
  findInstallation(id: string): Promise<ConnectorInstallation | null>;
  putUiPref(org: string, key: string, value: string, now: string): Promise<unknown>;
}, org: string, id: string) {
  const installation = await store.findInstallation(id);
  if (!installation || installation.org_id !== org) return;
  for (const field of ["api-key", "admin-key"]) {
    deleteKeychainSecret(installSecretRef("cloud-openai", id, field));
  }
  await store.putUiPref(org, `cloud-account.openai.${id}`, "null", new Date().toISOString());
}
