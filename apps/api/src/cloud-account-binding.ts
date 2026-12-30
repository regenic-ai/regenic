import { installSecretRef, readKeychainSecret, writeKeychainSecret, deleteKeychainSecret, type ConnectorInstallation } from "@regenic/domain";

interface Store {
  findInstallation(id: string): Promise<ConnectorInstallation | null>;
  getUiPref(org: string, key: string): Promise<string | null | undefined>;
  putUiPref(org: string, key: string, value: string, now: string): Promise<unknown>;
}
const pref = (id: string) => `cloud-account.openai.${id}`;
const secret = (id: string) => installSecretRef("cloud-openai", id, "api-key");
const adminSecret = (id: string) => installSecretRef("cloud-openai", id, "admin-key");

/** Installation ownership is checked before reading metadata or credentials. */
export async function bindOpenAIAccount(store: Store, org: string, id: string, project: string, key: string, adminKey?: string) {
  const row = await store.findInstallation(id);
  if (!row || row.org_id !== org) throw new Error("Installation not found");
  if (!/^proj_[A-Za-z0-9_-]{1,128}$/.test(project) || !/^sk-[A-Za-z0-9_-]{10,500}$/.test(key)) throw new Error("Invalid OpenAI project or API key");
  if (adminKey !== undefined && !/^sk-admin-[A-Za-z0-9_-]{10,500}$/.test(adminKey)) throw new Error("Invalid OpenAI admin key");
  const oldKey = await readKeychainSecret(secret(id));
  const oldAdminKey = await readKeychainSecret(adminSecret(id));
  writeKeychainSecret(secret(id), key);
  try {
    if (adminKey !== undefined) writeKeychainSecret(adminSecret(id), adminKey);
    else if (oldAdminKey) deleteKeychainSecret(adminSecret(id));
    await store.putUiPref(org, pref(id), JSON.stringify({ project_id: project }), new Date().toISOString());
  } catch (error) {
    if (oldKey) writeKeychainSecret(secret(id), oldKey); else deleteKeychainSecret(secret(id));
    if (oldAdminKey) writeKeychainSecret(adminSecret(id), oldAdminKey); else if (adminKey !== undefined) deleteKeychainSecret(adminSecret(id));
    throw error;
  }
  return { installation_id: id, project_id: project };
}

export async function readOpenAIAccount(store: Store, org: string, id: string) {
  const row = await store.findInstallation(id);
  if (!row || row.org_id !== org) return undefined;
  const raw = await store.getUiPref(org, pref(id));
  if (!raw) return undefined;
  let project_id: unknown;
  try { project_id = JSON.parse(raw)?.project_id; } catch { return undefined; }
  if (typeof project_id !== "string" || !/^proj_[A-Za-z0-9_-]{1,128}$/.test(project_id)) return undefined;
  const api_key = await readKeychainSecret(secret(id));
  const admin_key = await readKeychainSecret(adminSecret(id));
  return api_key ? { project_id, api_key, ...(admin_key ? { admin_key } : {}) } : undefined;
}

export async function removeOpenAIAccount(store: Store, org: string, id: string) {
  const row = await store.findInstallation(id);
  if (!row || row.org_id !== org) return;
  // Delete even without metadata to recover credentials left by earlier failures.
  // The metadata stays intact if deletion fails, so retry remains possible.
  deleteKeychainSecret(secret(id));
  deleteKeychainSecret(adminSecret(id));
  await store.putUiPref(org, pref(id), "null", new Date().toISOString());
}
