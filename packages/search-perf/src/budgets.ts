/**
 * Complexity gate for the CI corpus. Capacity curves stay in the bench and
 * do not read this number.
 */
export const RANKED_SCOPE_CI = {
  events: 2048,
  dimensions: 64,
  threads: 2,
  samples: 5,
  warmup: 1,
  limit: 10,
  /**
   * Scoped p50 / warm unscoped p50. Local 2026-12-08 run on this corpus:
   * lexical 24.0 (24.1 ms / 1.0 ms), vector 0.2 (2.2 ms / 10.8 ms).
   * The lexical gap is the attached event predicate, not a corpus rebuild.
   */
  lexicalScopedToUnscoped: 80,
  vectorScopedToUnscoped: 8,
  /** Second thread p50 / first thread p50. A one-sided rebuild moves this well above 1. */
  switchedThread: 3,
} as const;

export const INCREMENTAL_INDEX_CI = {
  documents: 32,
  doubled: 64,
  samples: 2,
  warmup: 1,
  /** upsert p50(2n) / upsert p50(n). Linear FTS writes stay near 2. */
  upsertGrowth: 4,
} as const;

export const QUERY_DURING_CI = {
  documents: 32,
  doubled: 64,
  samples: 2,
  warmup: 1,
  /** query p50(2n) / query p50(n) while upserts cycle. Writer wait stays near-linear. */
  queryGrowth: 8,
} as const;

export const SEARCH_E2E_CI = {
  /** sqlite-vec ranked KNN is unreliable below a few hundred rows. */
  events: 256,
  doubled: 512,
  dimensions: 64,
  threadEvents: 64,
  samples: 3,
  warmup: 1,
  limit: 10,
  /** HTTP p50(2n) / HTTP p50(n). Indexed hybrid lookup stays near 2. */
  requestGrowth: 4,
} as const;

export const SEARCH_AUTH_CI = {
  documents: 32,
  doubled: 64,
  samples: 2,
  warmup: 1,
  /** query p50(2n) / query p50(n). Authorization-set FTS stays near-linear. */
  queryGrowth: 8,
} as const;

export const SEARCH_AUTH_CACHE_CI = {
  documents: 32,
  doubled: 64,
  samples: 2,
  warmup: 1,
  /** warm p50(2n) / warm p50(n). Cached authorization FTS stays near-linear. */
  queryGrowth: 8,
} as const;

export const SEARCH_STAGES_CI = {
  /** sqlite-vec ranked KNN is unreliable below a few hundred rows. */
  events: 256,
  doubled: 512,
  dimensions: 64,
  threadEvents: 64,
  samples: 2,
  warmup: 1,
  limit: 10,
  /** in-process hybrid p50(2n) / p50(n). Indexed stages stay near 2. */
  searchGrowth: 4,
} as const;
