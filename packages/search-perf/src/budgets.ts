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
