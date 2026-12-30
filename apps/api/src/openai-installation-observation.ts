import { observeOpenAIModel, observeOpenAIProject } from "@regenic/model-provider";
import { readOpenAIAccount } from "./cloud-account-binding";

/** OpenAI identity and transport details stay within this adapter. */
export async function observeOpenAIInstallation(store: Parameters<typeof readOpenAIAccount>[0], orgId: string, installationId: string, model: string) {
  const binding = await readOpenAIAccount(store, orgId, installationId);
  if (!binding) return undefined;
  const observation = await observeOpenAIModel({ api_key: binding.api_key, project_id: binding.project_id, model });
  const project = binding.admin_key ? await observeOpenAIProject({ admin_key: binding.admin_key, project_id: binding.project_id, model }) : undefined;
  return { ...observation, ...(project ? { project } : {}) };
}
