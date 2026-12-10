import {
  ContextSearchInputSchema,
  observeSearch,
  searchObservationActive,
  timeSearchStageSync,
  type ContextEngine,
  type ContextRequest,
  type ContextSearchAfter,
  type EvidenceReference,
  type ContextSearchMatch,
  type SearchTiming,
} from "@regenic/domain";
import { ContextEngineError } from "./deterministic-context-engine";

export interface ContextSearchResult {
  request_id: string;
  snapshot_id: string;
  read_epoch: string;
  retrieval_profile: string;
  generation: string | null;
  coverage: { authorized_count: number; covered_count: number } | null;
  items: Array<{
    event_id: string;
    content_hash: string;
    source: string;
    occurred_at: string;
    rank: number;
    snippet: string;
    snippet_start: number;
    snippet_end: number;
    evidence: EvidenceReference[];
    matches?: ContextSearchMatch[];
  }>;
  degradation_flags: string[];
  truncated: boolean;
  timing?: SearchTiming;
}

export function contextSearchRequest(
  input: unknown,
  authority: Pick<ContextRequest, "id" | "org_id" | "principal">,
  searchAfter?: ContextSearchAfter,
): ContextRequest {
  const parsed = ContextSearchInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new ContextEngineError("invalid_request", "Invalid search query, filters, temporal selection or limit");
  }
  const body = parsed.data;
  const limit = body.limit ?? 20;
  return {
    ...authority,
    schema_version: "1.0",
    consumer_id: "personal-context-search",
    purpose: "display authorized personal search results",
    allowed_uses: ["display"],
    query: body.query.trim(),
    search_kind: body.kind ?? "all",
    ...(body.sort && body.sort !== "relevance" ? { search_sort: body.sort } : {}),
    ...(searchAfter ? { search_after: searchAfter } : {}),
    ...(body.filters ? { filters: body.filters } : {}),
    temporal: { mode: "current" },
    // Interactive pages keep the established 8k budget. A continuation seed asks
    // for a larger ordered hit pool, where max_items rather than text length must
    // decide whether a later page exists.
    budget: {
      profile: "personal-search-v1",
      max_tokens: limit <= 20 ? 8_000 : limit * 2_000,
      max_items: limit,
      max_raw_evidence: limit,
    },
    requested_kinds: ["event"],
  };
}

export class ContextSearcher {
  constructor(private readonly context: ContextEngine) {}

  async search(request: ContextRequest): Promise<ContextSearchResult> {
    if (!searchObservationActive()) {
      const { value, timing } = await observeSearch(() => this.search(request));
      return { ...value, timing };
    }
    const { snapshot, bundle } = await this.context.assemble(structuredClone(request));
    const trace = snapshot.retrieval_trace?.find((entry) => entry.retriever_id === "event-hybrid")
      ?? snapshot.retrieval_trace?.find((entry) => entry.retriever_id === "event-lexical-indexed");
    const items = timeSearchStageSync("publish", () => bundle.sections.flatMap((section) => section.items).map((item, index) => {
      const reference = item.evidence.find((entry) =>
        entry.event_id === item.resource_id && entry.content_hash === item.content_hash);
      if (item.kind !== "event" || !item.content_hash || typeof item.text !== "string" || !reference) {
        throw new ContextEngineError("invalid_candidate", "Search evidence is not bound to an authorized Event");
      }
      const route = trace?.routes.find((entry) => entry.event_id === item.resource_id);
      let start = item.search_matches ? 0 : route?.start ?? 0;
      if (start > 0 && /[\uDC00-\uDFFF]/.test(item.text.charAt(start)) &&
        /[\uD800-\uDBFF]/.test(item.text.charAt(start - 1))) start--;
      const snippet = Array.from(item.text.slice(start, start + 962)).slice(0, 480).join("");
      return {
        event_id: item.resource_id, content_hash: item.content_hash,
        source: reference.source, occurred_at: reference.occurred_at, rank: index + 1,
        snippet, snippet_start: start, snippet_end: start + snippet.length,
        evidence: item.evidence,
        ...(item.search_matches ? { matches: item.search_matches } : {}),
      };
    }));
    return {
      request_id: request.id, snapshot_id: snapshot.id, read_epoch: snapshot.read_epoch,
      retrieval_profile: snapshot.retrieval_profile_version,
      generation: trace?.mode === "hybrid" ? trace.generation ?? null : null,
      coverage: trace ? { authorized_count: trace.authorized_count, covered_count: trace.covered_count } : null,
      items, degradation_flags: bundle.degradation_flags,
      truncated: bundle.budget_ledger.truncated_items > 0,
    };
  }
}
