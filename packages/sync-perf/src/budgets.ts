/**
 * Complexity gates for CI corpora. Capacity curves stay in the bench.
 */
export const PLANNER_CI = {
  streams: 1_000,
  doubled: 2_000,
  samples: 3,
  warmup: 1,
  claim_limit: 32,
  /** plan p50(2n) / plan p50(n). Linear planning stays near 2. */
  planGrowth: 4,
} as const;

export const CATALOG_CI = {
  streams: 200,
  doubled: 400,
  page_size: 50,
  samples: 3,
  warmup: 1,
  refreshGrowth: 4,
} as const;

export const INGEST_CI = {
  streams: 8,
  doubled: 16,
  records_per_page: 5,
  pages_per_stream: 2,
  samples: 3,
  warmup: 1,
  ingestGrowth: 4,
} as const;

export const SQLITE_INGEST_CI = {
  records: 8,
  doubled: 16,
  samples: 2,
  warmup: 1,
  ingestGrowth: 4,
} as const;

export const RECOVERY_CI = {
  streams: 256,
  claim_limit: 32,
  samples: 3,
  warmup: 1,
} as const;

export const FRESHNESS_CI = {
  streams: 64,
  doubled: 128,
  samples: 3,
  warmup: 1,
  scanGrowth: 4,
  age_ms: 60_000,
} as const;

export const BOUNDARY_CI = {
  streams: 2,
  doubled: 4,
  records_per_page: 2,
  pages_per_stream: 1,
  samples: 2,
  warmup: 1,
  subprocessGrowth: 4,
} as const;

export const LIVE_FRESHNESS_CI = {
  streams: 8,
  doubled: 16,
  records: 4,
  age_ms: 15_000,
  samples: 2,
  warmup: 1,
  scanGrowth: 4,
} as const;

export const API_LOAD_CI = {
  records: 8,
  doubled: 16,
  samples: 2,
  warmup: 1,
  /** listInbox p50 while ingesting 2n vs n. Contention stays near-linear. */
  apiGrowth: 4,
} as const;

export const CONNECTION_WAIT_CI = {
  records: 4,
  doubled: 8,
  samples: 2,
  warmup: 1,
  /** listInbox p50(2n) / p50(n) on a stalled writer. Split reads stay near-linear. */
  apiGrowth: 8,
  /**
   * stallWriter holds the writer for 20 ms. Recorded connection and writer
   * wait must stay at or under this, so a read that queues behind the writer
   * fails the gate.
   */
  waitMaxMs: 5,
} as const;

export const QUICK_START_CI = {
  streams: 64,
  doubled: 128,
  page_size: 32,
  records_per_page: 1,
  samples: 3,
  warmup: 1,
  startGrowth: 6,
} as const;

export const STEADY_CI = {
  streams: 8,
  doubled: 16,
  ticks: 2,
  live_rate: 1,
  records_per_tick: 1,
  samples: 2,
  warmup: 1,
  tickGrowth: 4,
} as const;

export const THROTTLED_CI = {
  streams: 8,
  doubled: 16,
  records_per_page: 5,
  pages_per_stream: 2,
  throttle_every: 4,
  samples: 3,
  warmup: 1,
  ingestGrowth: 4,
} as const;

export const INTERACTIVE_CI = {
  streams: 1_000,
  doubled: 2_000,
  samples: 3,
  warmup: 1,
  /** plan p50(2n) / plan p50(n). Preferred-thread interactive stays near 2. */
  refreshGrowth: 4,
} as const;

export const SOURCE_CI = {
  streams: 2,
  doubled: 4,
  records_per_page: 1,
  pages_per_stream: 2,
  page_latency_ms: 2,
  error_every: 4,
  throttle_every: 4,
  samples: 2,
  warmup: 1,
  pollGrowth: 4,
} as const;

export const SOURCE_LOGNORMAL_CI = {
  streams: 2,
  doubled: 4,
  records_per_page: 1,
  pages_per_stream: 2,
  page_latency_ms: 2,
  latency_sigma: 0.5,
  samples: 2,
  warmup: 1,
  pollGrowth: 4,
} as const;

export const PUSH_CI = {
  batches: 8,
  doubled: 16,
  events: 2,
  samples: 2,
  warmup: 1,
  lag_ms: 15_000,
  /** ack p50(2n) / ack p50(n). Linear persist stays near 2. */
  ackGrowth: 4,
} as const;

export const BACKFILL_CI = {
  records: 16,
  doubled: 32,
  records_per_page: 8,
  samples: 2,
  warmup: 1,
  /** backfill p50(2n) / backfill p50(n). Linear persist stays near 2. */
  backfillGrowth: 4,
} as const;

export const RENEW_CI = {
  streams: 64,
  doubled: 128,
  samples: 3,
  warmup: 1,
  /** renew p50(2n) / renew p50(n). In-memory lease renew stays near 2. */
  renewGrowth: 4,
} as const;

export const SYNC_RUN_CI = {
  work: 64,
  doubled: 128,
  samples: 3,
  warmup: 1,
  /** command p50(2n) / command p50(n). Pause/resume/cancel stays near-linear. */
  commandGrowth: 4,
} as const;

export const SLOT_CI = {
  streams: 4,
  doubled: 8,
  slots: 1,
  page_latency_ms: 2,
  samples: 2,
  warmup: 1,
  waitGrowth: 8,
} as const;

export const QUEUE_CI = {
  streams: 256,
  doubled: 512,
  claim_limit: 32,
  overdue_ms: 5_000,
  samples: 3,
  warmup: 1,
  /** claim p50(2n) / claim p50(n). In-memory claim stays near 2. */
  claimGrowth: 4,
} as const;

export const QUARANTINE_CI = {
  records: 8,
  doubled: 16,
  samples: 2,
  warmup: 1,
  /** ingest p50(2n) / ingest p50(n). Isolated revise stays near 2. */
  ingestGrowth: 4,
} as const;

export const PROGRESS_CI = {
  streams: 32,
  doubled: 64,
  samples: 3,
  warmup: 1,
  /** scan p50(2n) / scan p50(n). In-memory progress stays near 2. */
  scanGrowth: 4,
} as const;

export const RETRY_CI = {
  records: 8,
  doubled: 16,
  samples: 2,
  warmup: 1,
  /** ingest p50(2n) / ingest p50(n). Conflict marking stays near-linear. */
  ingestGrowth: 4,
} as const;

export const RUNNER_CI = {
  pages: 2,
  doubled: 4,
  records_per_page: 2,
  samples: 2,
  warmup: 1,
  /** poll p50(2n) / poll p50(n). ConnectorRunner pages stay near-linear. */
  pollGrowth: 4,
} as const;

export const PUSH_RECONCILE_CI = {
  watermarks: 32,
  doubled: 64,
  samples: 2,
  warmup: 1,
  /** reconcile p50(2n) / reconcile p50(n). Gap re-push stays near-linear. */
  reconcileGrowth: 4,
} as const;

export const HOST_BOUNDARY_CI = {
  checks: 32,
  doubled: 64,
  samples: 2,
  warmup: 1,
  /** protocol p50(2n) / protocol p50(n). Envelope checks stay near-linear. */
  roundGrowth: 4,
} as const;

export const DURABLE_RECOVERY_CI = {
  streams: 32,
  doubled: 64,
  samples: 2,
  warmup: 1,
  /** reopen p50(2n) / reopen p50(n). SQLite reopen stays near-linear. */
  reopenGrowth: 4,
} as const;

export const TIMEOUT_CI = {
  pages: 2,
  doubled: 4,
  timeout_ms: 15,
  page_latency_ms: 40,
  control_timeout_ms: 200,
  samples: 2,
  warmup: 1,
  /** timeout p50(2n) / p50(n). Sequential deadline waits stay near-linear. */
  timeoutGrowth: 4,
} as const;
