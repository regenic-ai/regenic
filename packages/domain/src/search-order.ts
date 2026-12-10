import type { ContextSearchSort } from "./context-request";

/** Newest and oldest are a time scan. Relevance ranking does not apply. */
export function isChronologicalSearchSort(sort: ContextSearchSort | undefined): boolean {
  return sort === "newest" || sort === "oldest";
}

export interface SearchCandidateOrderKey {
  rank_score: number;
  occurred_at: string;
  candidate_id: string;
}

/**
 * Order already-matched search candidates.
 * Relevance keeps the rank score. Newest and oldest use occurred_at, so a
 * later weak match is not dropped in favor of an older strong one.
 */
export function compareSearchCandidateOrder(
  sort: ContextSearchSort | undefined,
  left: SearchCandidateOrderKey,
  right: SearchCandidateOrderKey,
): number {
  if (sort === "newest" || sort === "oldest") {
    const time = occurredMillis(left.occurred_at) - occurredMillis(right.occurred_at);
    const directed = sort === "newest" ? -time : time;
    return directed || compareIds(left.candidate_id, right.candidate_id);
  }
  return right.rank_score - left.rank_score || compareIds(left.candidate_id, right.candidate_id);
}

function occurredMillis(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
