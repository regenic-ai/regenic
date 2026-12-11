# Benchmarks

[简体中文](../zh/BENCHMARKS.md)

This page defines how Regenic measures the performance of search, sync,
automation, and the plugin host. Every benchmark uses the same tiers, the same
report schema, and the same regression rules, so that a result from one area
reads the same way as a result from another.

Functional correctness stays in [Automated testing](TESTING.md). Release gates
for large-scale sync stay in [Sync scalability acceptance](SYNC_SCALABILITY_ACCEPTANCE.md);
this page describes the harness that produces evidence for those gates.

## Status

| Area | Benchmarks | Gaps |
| --- | --- | --- |
| Search | `@regenic/search-perf` `bench:ranked-scope`, `bench:incremental`, `bench:query-during`, `bench:authorization`, `bench:auth-cache`, `bench:e2e`, and `bench:stages` on the nightly `bench` lane, with `zzzz_no_match_7f3a` as the lexical control; `@regenic/local-cli` `bench:conversation-scale` and `bench:semantic`; `@regenic/context-engine` `bench:retrieval`; `@regenic/vector-index` `bench:authorization`; `@regenic/embedding-provider` `bench:latency`; `@regenic/feishu-connector` `bench:catalog` | No committed baseline, so nightly `latency`/`throughput`/`ratio` tracks fail until one is added; e2e is an HTTP fixture, not Nest |
| Sync | `@regenic/sync-perf` `bench:planner`, `bench:catalog`, `bench:progress`, `bench:quick-start`, `bench:backfill`, `bench:ingest`, `bench:steady`, `bench:throttled`, `bench:interactive`, `bench:source`, `bench:source-lognormal`, `bench:slot-wait`, `bench:sqlite-ingest`, `bench:connection-wait`, `bench:runner`, `bench:timeout`, `bench:recovery`, `bench:durable-recovery`, `bench:renew`, `bench:sync-run`, `bench:queue`, `bench:quarantine`, `bench:retry`, `bench:push`, `bench:freshness`, `bench:live-freshness`, `bench:api-load`, `bench:connector-boundary`, `bench:host-boundary`, `bench:wal-blocked`, `bench:push-reconcile`; `packages/domain/test/sync-soak.test.cjs`; `SyncMetricsRegistry` p50/p95/p99 on `*_ms` series | Freshness clock age is not a live poller SLO; inbox reads are not Nest HTTP; slot wait is an in-process limiter, not Feishu CLI; `bench:timeout` is ConnectorRunner `timeout_ms`; `bench:host-boundary` checks the invocation envelope and live-push poll timeout, not the DSH connector-host bridge; durable recovery reopens the same SQLite file and does not kill an OS process |
| Automation | `@regenic/automation-perf` `bench:recipe-match`, `bench:attribute-candidates`, `bench:trigger`, `bench:schedule`, `bench:executor-start`, `bench:http-rpc`, `bench:pinned-dispatch`, `bench:pipeline`, `bench:delivery`, `bench:wait`, `bench:concurrency`, `bench:cancel`; `attribute_automation_*` series in `apps/api/src/personal-work-dispatch.ts` | Candidate scan does not read Authority or boot Nest; no connector-pinned local agent |
| Plugin host | `@regenic/plugin-perf` `bench:mount`, `bench:churn`, `bench:hot-reload`, `bench:cold-load`, `bench:tarball`, `bench:watch`, `bench:inventory`; functional tests in `packages/plugin-host`; `connector_slot_wait_ms` and `connector_subprocess_ms` series | Inventory does not import API `listPluginInventory`; churn heap/resources and cold-load RSS are recorded, not gated. `cycle_p50_growth` and `second_to_first` are max-gated at 4 |

## Tiers

| Tier | Trigger | Workload | Gate |
| --- | --- | --- | --- |
| Complexity | Every pull request (`pnpm test:ci`) | Small synthetic corpus, seconds per benchmark | Ratios only |
| Scale curve | Nightly `bench` lane | Synthetic workload at three or more sizes (for example 1k, 10k, 100k) | Regression against the stored baseline |
| Real data | Manual | Pinned public corpora or a dedicated test tenant | Report only |

### Complexity tier

A complexity gate compares two measurements taken in the same process on the
same corpus, for example scoped p50 divided by unscoped p50. Absolute
millisecond limits are not used in this tier because they fail on slower CI
runners without a code change. `RANKED_SCOPE_CI` in
`packages/search-perf/src/budgets.ts` is the reference pattern: each ratio
carries the local run that justified it.

`sync-soak.test.cjs` keeps functional assertions only. Planner timing lives in
`@regenic/sync-perf`.

### Scale tier

`pnpm test:bench` runs `scripts/testing/run.mjs bench`. The lane discovers
`packages/*/bench.manifest.json`, builds the selected performance package once,
and runs each benchmark's `node` entry directly. `REGENIC_BENCH_PACKAGE` limits
the lane to one package. The nightly workflow sets `REGENIC_BENCH_PROFILE=nightly`
and runs search, sync, automation, and plugin as separate jobs. Nightly passes `--samples 10` and `--warmup 2`. Watch, HTTP child, and
connector-subprocess benches use 8 samples and `confirm: 2`: a measurement
failure is run again and blocks only when the second run also fails. A missing
baseline is not retried. Every latency series records `mad_ms` and `cv`.
`lane-bench-summary` marks a bench `noisy` when some series has `cv` of at
least 0.5 and `mad_ms` of at least 1. Reports written with `--output` stay in
`coverage/test-evidence/`; the full JSON is not copied to the log.

`latency`, `throughput`, and `ratio` tracks compare with the committed baseline
only when the benchmark id, workload, platform, architecture, and Node major
version match. A higher latency or ratio, or a lower throughput, beyond the
benchmark's tolerance (default 20%) fails the lane. Nightly fails that benchmark
when the baseline file is missing. The `ci` profile records the report and skips
that comparison.

`max`, `min`, `exact`, and `curve` tracks do not use a baseline. `max`, `min`,
and `exact` compare the number with `limit`. `curve` checks each adjacent size
step: latency growth may not exceed the size ratio multiplied by `limit`. One
size point does not fail a curve. Every nightly workload uses at least three
sizes. The curve limit is half the pull-request doubling cap, so a doubled
workload may grow by that same cap. `plugin-churn` stays on `max` gates because
a later cycle should not get slower as the cycle count grows.

`lane-bench-summary` stores the comparison and separates `baseline_required`
from `measurement_failures`. The comparison is not a field of the benchmark
report. Baselines live in the repository and change only in a pull request that
states the cause of the change. Record them on the reference runner (Ubuntu,
Node 24) with the same workload the nightly lane produces.

### Real-data tier

Real-data runs follow [Million-message search benchmark](SEARCH_SCALE_BENCHMARK.md):
a pinned dataset revision, a manifest with counts and hashes, and a report
without message bodies or full local paths. Live-tenant runs follow the
account rules in [Automated testing](TESTING.md).

## Shared harness

`@regenic/bench-kit` holds the code every benchmark needs. It has no
`@regenic/*` dependencies. Each feature owns its own `*-perf` package; those
packages depend on `bench-kit` and on the production package they measure, and
they do not import each other.

| Package | Depends on | Measures |
| --- | --- | --- |
| `@regenic/bench-kit` | Node only | statistics, environment, clock, sample loop, report envelope, manifest parse, comparison |
| `@regenic/search-perf` | bench-kit, domain, lexical-index, vector-index | ranked lexical/vector scope, incremental FTS upsert, query during upsert, lexical authorization-set cost, authorization-hash cache reuse, HTTP hybrid e2e, in-process hybrid stages |
| `@regenic/sync-perf` | bench-kit, domain, authority-store, blob-store, connector-contract, better-sqlite3 | planner, catalog refresh, progress/ETA (`remaining_streams`, range not a percentage), quick-start, archive backfill to a record cap, ingest pages (empty-page control), steady ticks, throttled ingest, interactive plan, injected source latency (fixed and log-normal) and poll errors/429, in-process slot wait, SQLite persist (WAL/RSS/heap/`database_transaction_ms`), split-store `connection_wait_ms` / `writer_wait_ms` / `exec_ms`, ConnectorRunner poll (`ingest_ms` / `settle_ms`) and poll deadline, lease reclaim and cursor settle, SQLite reopen after close, lease renew (`lease_renewal_errors`), archive run pause/resume/cancel, work-queue lag and lease conflicts, quarantine revise, retryable ingest (`retryable_failures`), push ingest ack/backpressure/`push_lag_ms`, freshness scan, ingest-clock freshness, inbox reads during ingest (`api_latency_ms` / `writer_wait_ms`), stdio poll overhead, invocation-protocol checks, live-push poll timeout (`push_tail_errors`), WAL blocked by a reader, push watermark reconcile (`push_reconcile_ms`) |
| `@regenic/automation-perf` | bench-kit, domain | `matchRecipe`, attribute-change candidate filter (`attribute_automation_candidates`), `openOrUpdateWorkItem` (`match_ms` / `open_ms`), pull due-scan and overdue lag, fake executor start, HTTP child start, pinned `forSource` dispatch, inbound-to-delivery pipeline (`attribute_automation_dispatch_ms` / `attribute_automation_outbox_lag_ms`), write-back, dead letters, admission wait, cancel |
| `@regenic/plugin-perf` | bench-kit, plugin-host | `createHost` / `plugin` / `dispose` (independent and inject-chain), mount/dispose churn (RSS/heap/resources/listeners), in-process replace, metadata-only cold load (RSS per plugin), tarball unpack, `fs.watch` detect, inventory list |

Production packages and applications do not depend on `bench-kit` or on any
`*-perf` package. `scripts/check-dependency-boundaries.mjs` enforces that split.

The runner in `scripts/testing/bench.mjs` reads manifests with the filesystem,
builds the selected package once, and runs the `node` command from each
`bench:*` script. It does not import feature packages. Direct
`pnpm run bench:*` still builds its own dependencies.

### Report schema

Every benchmark writes the same envelope:

```json
{
  "schema_version": "1.0",
  "benchmark": "sync-steady",
  "source_sha": "…",
  "environment": { "platform": "darwin", "arch": "arm64", "node": "v22.14.0", "cpu": "…", "logical_cpus": 12, "total_memory_bytes": 0 },
  "workload": { "streams": 10000, "records_per_page": 100 },
  "measurements": {},
  "limitations": []
}
```

`workload` holds every input that changes the result. `limitations` names what
the benchmark does not measure, so that a reader does not attribute a gap to the
wrong layer.

### Control measurement

Each benchmark records one measurement that runs the same path with no useful
work, so that harness and framework overhead can be separated from the cost of
the feature. Examples: a query with no matches
(`zzzz_no_match_7f3a`), an empty connector page, a recipe that matches nothing,
and a plugin whose `apply` returns immediately.

### Percentiles in production metrics

`SyncMetricsRegistry` stores count, sum, max, and last per series. Latency
series (`*_ms`) also keep a fixed-bucket histogram in
`packages/domain/src/latency-histogram.ts`, so the registry and the sync metrics
view can return approximate p50, p95, and p99. Counter series are unchanged.
Exact sample-array percentiles stay in `bench-kit`; production code does not
import that package.

## Search

Search benchmarks measure two separate things: retrieval quality and latency.

| Benchmark | Measures | Tier |
| --- | --- | --- |
| `bench:retrieval`, `bench:semantic` | Recall and ranking on the fixtures in `packages/context-engine/evaluation/` | Scale (quality has no size axis; regression on recall@k) |
| `bench:ranked-scope` | Lexical and vector ranked scope: unscoped, thread, switched thread, broad time, common term | Complexity (`RANKED_SCOPE_CI`) and scale |
| `bench:incremental` | `upsertDocuments` throughput and `matchAuthorized` latency after the last batch | Complexity (`INCREMENTAL_INDEX_CI`) and scale |
| `bench:query-during` | `matchAuthorized` while `upsertDocuments` cycles on the same SQLite connection | Complexity (`QUERY_DURING_CI`) and scale |
| `bench:authorization` (`search-perf`) | Lexical `matchAuthorized` over a full, half, and empty authorized set | Complexity (`SEARCH_AUTH_CI`) and scale |
| `bench:auth-cache` | Warm `matchAuthorized` with `authorization_hash` vs cold rebuild | Complexity (`SEARCH_AUTH_CACHE_CI`) and scale |
| `bench:authorization` (`vector-index`) | Vector authorization set cost by corpus size | Scale |
| `bench:latency` | Embedding inference latency and preemption | Scale |
| `bench:conversation-scale` | SQLite FTS staging and candidate match on WildChat | Real data |
| `bench:e2e` | HTTP request to hybrid lexical + vector + RRF + JSON over the `search-perf` corpus | Complexity (`SEARCH_E2E_CI`) and scale |
| `bench:stages` | In-process hybrid lexical + vector + RRF + publish (`observeSearch` stages, no HTTP) | Complexity (`SEARCH_STAGES_CI`) and scale |

`bench:e2e` serves that hybrid path on a local HTTP fixture seeded by the
`search-perf` corpus builder. It reports request p50/p95/p99 and
`observeSearch` stage share (`lexical`, `vector`, `rerank`, `publish`). Stage
`elapsed_ms` keeps 0.001 ms, so a request under 2 ms still shows which stage
ran. Sync latency histograms still bucket on whole milliseconds. It does
not boot Nest, infer embeddings, or run authorization middleware. Empty `q` is
the control. `bench:stages` times the same hybrid helper in-process, without
HTTP, so stage share is not mixed with fixture serialization.

`bench:incremental` reports records indexed per second and query latency after
each upsert batch. `lexical-index-incremental-baseline.json` remains the quality
bar for ranking scores; it is not a latency baseline. `bench:query-during`
interleaves `matchAuthorized` with `upsertDocuments` on one SQLite connection;
`better-sqlite3` serializes, so `writer_to_idle` is the wait signal, not
overlapping I/O. `search-perf` `bench:authorization` times `matchAuthorized`
with a full authorized set, a half set, and an empty set plus
`zzzz_no_match_7f3a` as the control. It does not run vector authorization.
`bench:auth-cache` primes `authorization_hash` coverage, then times warm
reuse against a cold rebuild of the authorized set.

## Sync

Sync benchmarks produce the evidence for the performance gates in
[Sync scalability acceptance](SYNC_SCALABILITY_ACCEPTANCE.md).

### Source

A benchmark connector built on `@regenic/connector-test-utils` replaces the
remote source. Its configuration is part of `workload`:

| Setting | Meaning |
| --- | --- |
| `streams` | Catalog size |
| `records_per_page`, `pages_per_stream` | History depth |
| `page_latency_ms` | Source latency distribution (fixed in `bench:source`, seeded log-normal in `bench:source-lognormal`) |
| `rate_429`, `rate_error` | Share of polls that throttle or fail (`throttleEvery` / `errorEvery`) |
| `live_rate` | New records per stream per minute during steady state |
| `transport` | `embedded` or `subprocess` |

### Scenarios

| Scenario | Description |
| --- | --- |
| `sync-catalog` | Paged directory refresh (`bench:catalog`) |
| `sync-progress` | Catalog coverage, remaining streams, and ETA range (`bench:progress`) |
| `sync-quick-start` | Empty store; catalog discovery and first live page per stream (`bench:quick-start`) |
| `sync-backfill` | Archive backfill to a fixed record count (`bench:backfill`) |
| `sync-steady` | All streams live; new records arrive at `live_rate` (`bench:steady`) |
| `sync-throttled` | Ingest with a deterministic every-Nth throttle (`bench:throttled`) |
| `sync-source` | Injected `page_latency_ms` and deterministic `rate_error` (`bench:source`) |
| `sync-source-lognormal` | Seeded log-normal `page_latency_ms` around the same mean (`bench:source-lognormal`) |
| `sync-push` | `PushIngestGate` unique ack, replay duplicates, admission backpressure, and injected-clock `push_lag_ms` (`bench:push`) |
| `sync-slot-wait` | Concurrent polls share N in-process slots (`bench:slot-wait`) |
| `sync-connection-wait` | `listInbox` on a split readonly connection while `stallWriter` holds the writer for 20 ms. `connection_wait_ms` and `writer_wait_ms` must stay at or under 5 ms (`bench:connection-wait`) |
| `sync-runner` | `ConnectorRunner` poll through `IngestionService` on SQLite; `ingest_ms` on pages, `settle_ms` on the empty-page control (`bench:runner`) |
| `sync-timeout` | `ConnectorRunner` poll with `timeout_ms` shorter than injected source latency; no-delay control completes (`bench:timeout`) |
| `sync-host-boundary` | A child asserts the invocation envelope, one wrong protocol must be rejected, a slow reply hits the client deadline, and `asConnectorHost` live push records `push_tail_errors` while an empty poll stays at zero (`bench:host-boundary`) |
| `sync-wal-blocked` | A second connection holds a read transaction after the WAL passes 32 MiB. The next `commitSyncPage` must record `wal_blocked_by_reader`; the commit after that reader closes must not (`bench:wal-blocked`) |
| `sync-push-reconcile` | Page in-memory watermarks and re-push gaps through `PushIngestGate`. Caught-up watermarks re-push nothing. `push_reconcile_ms` is local (`bench:push-reconcile`) |
| `sync-recovery` | A worker is killed after claim and before settle; the lease expires and the page replays. `cursor_advances_without_settle` is exact 0, settle must advance the cursor, and reclaim p50 stays within 2× linear (`bench:recovery`) |
| `sync-durable-recovery` | Close SQLite and open a new store on the same file. Settled cursors stay, a held lease rejects a second owner, and a missing stream stays absent (`bench:durable-recovery`) |
| `sync-renew` | Acquire then renew ok / wrong owner / expired; `lease_renewal_errors` (`bench:renew`) |
| `sync-run` | Archive run pause, resume, then cancel attached work (`bench:sync-run`) |
| `sync-queue` | Work due in the past is claimed; `work_queue_lag_ms`, `lease_wait_ms`, and `lease_conflicts` (`bench:queue`) |
| `postgres-lease` | Two PostgreSQL stores claim one batch with `FOR UPDATE SKIP LOCKED`. Each row is settled by its owner, and the other owner gets null. This runs in `packages/authority-store/test/sync-work.test.cjs` when `TEST_DATABASE_URL` is set. The bench lane does not open PostgreSQL |
| `sync-quarantine` | `revise` without a current identity is quarantined; create is the control (`bench:quarantine`) |
| `sync-retry` | Atomic page commit throws `AuthorityConflictError`; records are `retryable_failure` (`bench:retry`) |
| `sync-planner` | `planDueSyncWork` and `claimSyncWork` at 1k, 10k, and 100k streams (today's soak, as a curve) |
| `sync-interactive` | Steady-plane plan with a preferred live thread (`bench:interactive`) |

### Measurements

- Ingest throughput: accepted records per second; duplicates and quarantined records
  (`bench:quarantine` for revise-without-current); retryable failures
  (`bench:retry`, `retryable_failures`). Replaying a SQLite batch must accept
  nothing and duplicate every record (`replay_accepted` and `replay_shortfall`
  are exact 0; `invalid` is exact 0).
- Catalog coverage, remaining streams, and ETA as a low/high millisecond range
  (`bench:progress`). Remaining 0 yields no ETA and never a record percentage.
- Freshness p95 for hot streams (`freshness_ms`).
- Interactive refresh p95 when a thread opens (`bench:interactive`); planner
  only, not an API thread-open.
- Archive backfill to a record cap (`bench:backfill`); inbox `listInbox`
  latency during ingest (`bench:api-load`); not Nest HTTP.
- Ingest-then-clock freshness (`bench:live-freshness`) in addition to the
  synthetic 60s histogram scan.
- Queue lag, lease wait, and lease conflicts (`bench:queue`); lease renew
  errors (`bench:renew`); archive run pause/resume/cancel (`bench:sync-run`);
  database transaction time (`bench:sqlite-ingest`, recorded); inbox
  `api_latency_ms` and ingest `writer_wait_ms` (`bench:api-load`, recorded);
  split-store `connection_wait_ms` / `writer_wait_ms` are max-gated at 5 ms
  while the writer is stalled for 20 ms, and `exec_ms` is recorded
  (`bench:connection-wait`); push lag (`bench:push`, injected clock).
- ConnectorRunner page ingest (`ingest_ms`) and empty-page settle
  (`settle_ms`, `bench:runner`) keep 0.001 ms from `performance.now()`;
  poll deadline (`bench:timeout`, `DeadlineExceededError`).
- `sync-wal-blocked`: `wal_blocked_by_reader` must be at least 1 while a reader
  pins a WAL of at least 32 MiB, and `control_blocked` must be 0 after that
  reader closes. PASSIVE reports that shortfall as `log > checkpointed`.
  This is one SqliteAuthorityStore plus a second connection.
- `sync-push-reconcile`: `unpushed` and `gaps_left` must be 0, and a caught-up
  install must re-push nothing. Adjacent reconcile p50 stays within 2× the
  size ratio. This does not call the API reconcile wrapper.
- `sync-host-boundary`: one mismatched protocol must be rejected, no accepted
  envelope may be dropped, one slow child reply must hit the client deadline,
  `tail_errors` must be at least 1, and the empty-poll control must stay 0.
  Adjacent protocol-check p50 stays within 2× the size ratio.
- Source poll time (`bench:source`) includes fixed `page_latency_ms` and
  `error_every` 4. `errors` is at least 1, and the zero-error control stays at 0.
  A poll that is also a throttle multiple counts as 429, so `rate_429` stays on
  `bench:throttled`. In-process `connector_slot_wait_ms`
  (`bench:slot-wait`), and `connector_subprocess_ms`.
- Peak RSS, heap, SQLite WAL size, and `database_transaction_ms` after ingest
  (`bench:sqlite-ingest`; recorded, not gated).
- For `sync-recovery`: time to reclaim and replay, and the count of cursor
  advances without a settled page. The lane requires
  `cursor_advances_without_settle` to be 0, `cursor_advances_after_settle` to
  be at least 1, and adjacent reclaim p50 to stay within 2× the size ratio.
- `postgres-lease`: 32 due rows, two connections, `limit` 32. The combined
  claim has 32 distinct ids. Settling with the other owner returns null.
- `sync-durable-recovery` reopens the same SQLite file. `cursors_lost`,
  `held_lease_stolen`, and `control_present` must be 0. Adjacent reopen p50
  stays within 2× the size ratio. This is a new store instance, not a killed OS process.

The acceptance targets (refresh under 3 s, freshness under 60 s, API under
300 ms, all at p95) are checked in the scale tier on the reference runner and
reported, not gated, on other hardware.

## Automation

Automation benchmarks measure the platform cost from an inbound record to a
delivered result. The executor is a fake JSON-RPC child process with a
configurable run time, as in `apps/api/test/host-executor-integration.test.cjs`,
so model and agent time do not enter the result.

### Scenarios

| Scenario | Description |
| --- | --- |
| `recipe-match` | N recipes against M records through `recipe-match` and `recipe-trigger`; N in 10, 100, 1,000 |
| `automation-attribute-candidates` | Filter and match in-memory `attribute_change` recipes; push recipes are the zero-candidate control (`bench:attribute-candidates`) |
| `automation-trigger` | Inbound record to work item (`match_ms` / `open_ms`); dispatch and executor start stay on `bench:pipeline` / `bench:executor-start` |
| `automation-pinned-dispatch` | `LocalExecutorPluginRegistry.forSource` then fake executor start |
| `automation-pipeline` | Inbound record through match, open, pinned start, and write-back ack (`bench:pipeline`) |
| `automation-concurrency` | K concurrent work items with executor admission limits |
| `automation-wait` | Delayed fake starts queued behind `max_concurrent` (`bench:wait`) |
| `automation-delivery` | Executor result to write-back, with injected send timeouts, failures, and dead letters |
| `automation-schedule` | 1,000 pull-scheduled recipes on an injected clock |
| `automation-cancel` | Cancellation of running work items |

### Measurements

- Match throughput (recipe-subject pairs per second, `recipes_scanned_per_second`)
  and latency by recipe count. The lane gates the p50 curve.
  `bench:attribute-candidates` filters `attribute_change` recipes, records
  `attribute_automation_candidates` as the pending change count, and requires
  the all-push control to report zero candidates.
- Stage latency p50 and p95: record accepted, work item created, dispatched,
  executor started, result recorded, delivery acknowledged. `bench:trigger`
  records `match_ms` and `open_ms`. `bench:pipeline` records
  `attribute_automation_dispatch_ms` and `attribute_automation_outbox_lag_ms`
  (same-clock enqueue, so outbox lag is 0).
- Executor wait time under admission limits (`bench:wait`). `wait` is the
  repeated wall time of the whole queue. `queue_p50_ms` is the last run's
  per-item slot delay, so the queue-position staircase is not marked noisy.
- Retries, dead letters (`bench:delivery`), and duplicate write-backs per
  idempotency key (must be zero).
- Schedule drift: `max_abs_drift_ms` is next-run identity (must be 0);
  `overdue_lag_ms` is now minus `next_run_at` for due recipes (`bench:schedule`).
- Cancellation latency: request to executor stop.

## Plugin host

Plugin benchmarks measure the host, the market loader, and the connector
subprocess boundary.

### Scenarios

| Scenario | Description |
| --- | --- |
| `plugin-mount` | `createHost`, `plugin`, and `dispose` for 1, 10, and 50 plugins, with and without `inject` chains |
| `plugin-cold-load` | API startup with N market plugins installed; the loader reads metadata without activation |
| `plugin-tarball` | Unpack a gzip archive of plugin manifests, then read metadata without activation |
| `plugin-watch` | `fs.watch` detect latency for a new file; `WATCH_DEBOUNCE_MS` (400) listed separately |
| `plugin-inventory` | Extra plugin manifests plus first-party stubs, sorted first_party then id |
| `plugin-hot-reload` | A change in the plugin directory until the driver and executor registries reflect it |
| `plugin-churn` | 1,000 cycles of install, enable, disable, and remove |
| `connector-boundary` | The same connector page through the embedded and subprocess invokers |

### Measurements

- Mount and dispose latency per plugin; ready time for dependent inject chains
  (`last_ready_ms`, chain vs independent).
- Startup time and RSS per installed plugin (`bench:cold-load`; RSS recorded,
  not gated).
- Hot reload latency, reported with the 400 ms watch debounce
  (`WATCH_DEBOUNCE_MS`) shown separately.
- Tarball unpack latency for N plugin manifests, then metadata read without
  activation.
- Directory watch detect latency; debounce is listed, not waited.
- Inventory list latency for extras plus first-party stubs.
- After `plugin-churn`: RSS, heap, `process.getActiveResourcesInfo` length, and
  process event listeners compared with the starting values (recorded, not
  gated). `cycle_p50_growth` and `second_to_first` are max-gated at 4.
- Subprocess overhead per page: subprocess time minus embedded time, and slot
  wait.

## Adding a benchmark

1. Put the workload builder and measurement in the package that owns the
   feature, under `bench/`, or in a dedicated `*-perf` package when it needs
   several packages.
2. Add a `bench:<name>` script that builds its dependencies and writes a report
   in the shared schema.
3. Add a control measurement and a `limitations` list.
4. Add a complexity gate with ratios when the path is on a pull request
   critical path.
5. Register the benchmark in that package's `bench.manifest.json`. Use
   `latency`, `throughput`, or `ratio` when a committed baseline should catch
   regressions, and `max`, `min`, `exact`, or `curve` for limits that do not
   need one. Commit the first nightly baseline from the Ubuntu / Node 24 runner
   with the workload that runner produced.

## Out of scope

- Model quality and model latency for agent runs; automation benchmarks use a
  fake executor.
- Remote source rate limits and network conditions; sync benchmarks use a
  benchmark connector.
- Desktop rendering performance.
- Live accounts or tenants in CI.
