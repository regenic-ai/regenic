/** Read-only observation for an explicitly configured OpenAI API credential. */
export interface OpenAIAccountObservation {
  authentication: "accepted" | "rejected" | "unknown";
  model_visibility: "visible" | "unknown";
}

/** A visible model is not proof of inference access or available funds. */
export async function observeOpenAIModel(input: {
  api_key: string;
  model: string;
  project_id?: string;
  fetch?: typeof fetch;
}): Promise<OpenAIAccountObservation> {
  if (!input.api_key.trim() || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.model) ||
      (input.project_id !== undefined && !/^proj_[A-Za-z0-9_-]{1,128}$/.test(input.project_id))) {
    return { authentication: "unknown", model_visibility: "unknown" };
  }
  const headers: Record<string, string> = { Authorization: `Bearer ${input.api_key}`, Accept: "application/json" };
  if (input.project_id) headers["OpenAI-Project"] = input.project_id;
  try {
    const response = await (input.fetch ?? fetch)(`https://api.openai.com/v1/models/${encodeURIComponent(input.model)}`, {
      method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401) return { authentication: "rejected", model_visibility: "unknown" };
    if (response.ok) return { authentication: "accepted", model_visibility: "visible" };
  } catch { /* network failures and unsupported permissions are unknown */ }
  return { authentication: "unknown", model_visibility: "unknown" };
}
