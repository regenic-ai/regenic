/**
 * Complexity gates for CI corpora. Capacity curves stay in the bench.
 */
export const RECIPE_MATCH_CI = {
  recipes: 64,
  doubled: 128,
  subjects: 64,
  samples: 5,
  warmup: 1,
  /** match p50(2n recipes) / match p50(n). Linear scans stay near 2. */
  matchGrowth: 4,
} as const;

export const TRIGGER_CI = {
  recipes: 64,
  doubled: 128,
  subjects: 64,
  samples: 5,
  warmup: 1,
  triggerGrowth: 4,
} as const;

export const SCHEDULE_CI = {
  recipes: 128,
  doubled: 256,
  overdue_ms: 5_000,
  samples: 5,
  warmup: 1,
  scanGrowth: 4,
} as const;

export const EXECUTOR_CI = {
  items: 32,
  doubled: 64,
  samples: 5,
  warmup: 1,
  startGrowth: 4,
} as const;

export const DELIVERY_CI = {
  items: 256,
  doubled: 512,
  samples: 5,
  warmup: 1,
  deliveryGrowth: 4,
} as const;

export const CONCURRENCY_CI = {
  items: 64,
  doubled: 128,
  max_concurrent: 8,
  samples: 5,
  warmup: 1,
  admitGrowth: 4,
} as const;

export const CANCEL_CI = {
  items: 32,
  doubled: 64,
  samples: 5,
  warmup: 1,
  cancelGrowth: 4,
} as const;

export const HTTP_RPC_CI = {
  items: 4,
  doubled: 8,
  samples: 2,
  warmup: 1,
  startGrowth: 4,
} as const;

export const PINNED_DISPATCH_CI = {
  items: 64,
  doubled: 128,
  samples: 5,
  warmup: 1,
  /** dispatch p50(2n) / dispatch p50(n). Linear pinned start stays near 2. */
  dispatchGrowth: 4,
} as const;

export const PIPELINE_CI = {
  items: 32,
  doubled: 64,
  samples: 5,
  warmup: 1,
  /** pipeline p50(2n) / pipeline p50(n). Match through ack stays near 2. */
  pipelineGrowth: 4,
} as const;

export const ATTRIBUTE_CANDIDATES_CI = {
  recipes: 64,
  doubled: 128,
  changes: 16,
  samples: 3,
  warmup: 1,
  /** scan p50(2n) / scan p50(n). Candidate filtering stays near-linear. */
  scanGrowth: 4,
} as const;

export const WAIT_CI = {
  items: 8,
  doubled: 16,
  max_concurrent: 2,
  run_ms: 1,
  samples: 5,
  warmup: 1,
  /** wait p50(2n) / wait p50(n). Queue depth stays near-linear. */
  waitGrowth: 8,
} as const;
