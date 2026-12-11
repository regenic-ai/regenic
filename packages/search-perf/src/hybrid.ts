import { observeSearch, timeSearchStage, timeSearchStageSync, type SearchTiming } from "@regenic/domain";
import { queryVector, type SearchCorpus } from "./corpus";

const RRF_K = 60;

export interface HybridSearchResult {
  matched: string[];
  timing: SearchTiming;
}

export async function hybridSearch(
  corpus: SearchCorpus,
  query: string,
  limit: number,
): Promise<HybridSearchResult> {
  if (query.length === 0) {
    return { matched: [], timing: { total_ms: 0, stages: [] } };
  }
  const observed = await observeSearch(async () => {
    const lexical = await timeSearchStage("lexical", () => rankedLexical(corpus, query, limit));
    const vector = await timeSearchStage("vector", () => rankedVector(corpus, limit));
    const fused = timeSearchStageSync("rerank", () => rrf(lexical, vector, limit));
    return timeSearchStageSync("publish", () => fused);
  });
  return { matched: observed.value, timing: observed.timing };
}

async function rankedLexical(corpus: SearchCorpus, query: string, limit: number): Promise<string[]> {
  const matchRanked = corpus.lexical.matchRanked;
  if (!matchRanked) throw new Error("Lexical index has no ranked search");
  const result = await matchRanked.call(corpus.lexical, {
    org_id: corpus.orgId,
    authority_path: corpus.authorityPath,
    stamp: "search-perf:1",
    query,
    limit,
  });
  return result.matched.map((key) => key.event_id);
}

async function rankedVector(corpus: SearchCorpus, limit: number): Promise<string[]> {
  const matchRanked = corpus.vector.matchRanked;
  if (!matchRanked) throw new Error("Vector index has no ranked search");
  const result = await matchRanked.call(corpus.vector, {
    org_id: corpus.orgId,
    generation: corpus.generation.id,
    authority_path: corpus.authorityPath,
    stamp: "search-perf:1",
    query_vector: queryVector(corpus.generation.model.dimensions),
    limit,
  });
  return result.matched.map((hit) => hit.event_id);
}

function rrf(lexical: string[], vector: string[], limit: number): string[] {
  const scores = new Map<string, number>();
  for (const [rank, id] of lexical.entries()) {
    scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + rank + 1));
  }
  for (const [rank, id] of vector.entries()) {
    scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + rank + 1));
  }
  return [...scores.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([id]) => id);
}
