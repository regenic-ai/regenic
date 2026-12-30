/** Administrative project settings. Limits are configured ceilings, not remaining capacity. */
export interface OpenAIProjectObservation {
  project_model_policy: "allows" | "denies" | "unknown";
  rate_ceiling: { requests_per_minute: number; tokens_per_minute: number } | null;
  spend_limit: { cents: number; currency: "USD"; enforcement: "inactive" | "enforcing" } | null;
  reported_cost: { usd: number; since: string; observed_at: string } | null;
}

export async function observeOpenAIProject(input: { admin_key: string; project_id: string; model: string; fetch?: typeof fetch; now?: () => number }): Promise<OpenAIProjectObservation> {
  const result: OpenAIProjectObservation = { project_model_policy: "unknown", rate_ceiling: null, spend_limit: null, reported_cost: null };
  if (!input.admin_key.trim() || !/^proj_[A-Za-z0-9_-]{1,128}$/.test(input.project_id) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.model)) return result;
  const base = `https://api.openai.com/v1/organization/projects/${encodeURIComponent(input.project_id)}`;
  const request = input.fetch ?? fetch;
  async function get(url: string): Promise<any> {
    try {
      const response = await request(url, { headers: { Authorization: `Bearer ${input.admin_key}`, Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(5000) });
      if (!response.ok) { await response.body?.cancel().catch(() => undefined); return null; }
      const length = Number(response.headers.get("content-length") ?? "0");
      if (length > 1024 * 1024) { await response.body?.cancel().catch(() => undefined); return null; }
      if (!response.body) return null;
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 1024 * 1024) { await reader.cancel(); return null; }
          chunks.push(part.value);
        }
      } finally { reader.releaseLock(); }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch { return null; }
  }
  const now = new Date((input.now ?? Date.now)());
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const query = new URLSearchParams({ start_time: String(Math.floor(month.getTime() / 1000)), bucket_width: "1d", limit: "180" });
  query.append("project_ids[]", input.project_id);
  const [policy, limits, spend, costs] = await Promise.all([get(`${base}/model_permissions`), get(`${base}/rate_limits?limit=100`), get(`${base}/spend_limit`), get(`https://api.openai.com/v1/organization/costs?${query}`)]);
  if ((policy?.mode === "allow_list" || policy?.mode === "deny_list") && Array.isArray(policy.model_ids) && policy.model_ids.every((x: unknown) => typeof x === "string")) {
    const listed = policy.model_ids.includes(input.model);
    result.project_model_policy = (policy.mode === "allow_list" ? listed : !listed) ? "allows" : "denies";
  }
  if (limits?.has_more === false && Array.isArray(limits.data)) {
    const matches = limits.data.filter((row: any) => row?.model === input.model);
    if (matches.length === 1 && Number.isSafeInteger(matches[0].max_requests_per_1_minute) && matches[0].max_requests_per_1_minute >= 0 && Number.isSafeInteger(matches[0].max_tokens_per_1_minute) && matches[0].max_tokens_per_1_minute >= 0) result.rate_ceiling = { requests_per_minute: matches[0].max_requests_per_1_minute, tokens_per_minute: matches[0].max_tokens_per_1_minute };
  }
  if (spend?.object === "project.spend_limit" && spend.currency === "USD" && spend.interval === "month" && Number.isSafeInteger(spend.threshold_amount) && spend.threshold_amount >= 0 && (spend.enforcement?.status === "inactive" || spend.enforcement?.status === "enforcing")) result.spend_limit = { cents: spend.threshold_amount, currency: "USD", enforcement: spend.enforcement.status };
  if (costs?.has_more === false && Array.isArray(costs.data) && costs.data.length > 0) {
    const amounts: number[] = [];
    let valid = true;
    for (const bucket of costs.data) {
      if (!Array.isArray(bucket?.results)) { valid = false; break; }
      for (const entry of bucket.results) {
        if (entry?.amount?.currency !== "usd" || typeof entry.amount.value !== "number" || !Number.isFinite(entry.amount.value)) { valid = false; break; }
        amounts.push(entry.amount.value);
      }
    }
    if (valid) result.reported_cost = { usd: amounts.reduce((a, b) => a + b, 0), since: month.toISOString(), observed_at: now.toISOString() };
  }
  return result;
}
