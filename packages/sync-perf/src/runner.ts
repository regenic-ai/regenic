import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { SqliteAuthorityStore } from "@regenic/authority-store/sqlite";
import { FsBlobStore } from "@regenic/blob-store";
import {
  ConnectorRunner,
  IngestionService,
  InProcessConnectorInvoker,
  SyncMetricsRegistry,
} from "@regenic/domain";
import { BENCH_CONNECTOR, BENCH_NOW, BENCH_ORG, pollCursor, pollingConnector } from "./source";

const LEASE_MS = 30_000;

export interface RunnerPollMeasurement {
  pages: number;
  records_per_page: number;
  poll: LatencyStats;
  completed: number;
  accepted: number;
  ingest_ms: number;
  settle_ms: number;
  source_poll_ms: number;
  control_completed: number;
  control_accepted: number;
  control_ingest_ms: number;
  control_settle_ms: number;
}

export async function measureRunnerPoll(
  pages: number,
  options: SampleOptions & { recordsPerPage: number },
): Promise<RunnerPollMeasurement> {
  if (!Number.isSafeInteger(pages) || pages < 1) {
    throw new Error("Runner poll measurement needs at least one page");
  }
  if (!Number.isSafeInteger(options.recordsPerPage) || options.recordsPerPage < 1) {
    throw new Error("Runner poll measurement needs at least one record per page");
  }
  const root = await mkdtemp(join(tmpdir(), "regenic-sync-perf-runner-"));
  const store = new SqliteAuthorityStore(join(root, "authority.db"));
  const blobs = new FsBlobStore(join(root, "blobs"));
  const service = new IngestionService(blobs, store);
  await store.createInstallation({
    id: BENCH_CONNECTOR,
    org_id: BENCH_ORG,
    connector_type: "fake",
    status: "enabled",
    config: {},
    created_at: BENCH_NOW,
  });
  let seq = 0;
  try {
    const poll = await measureSamples(
      () => runPages(store, service, pages, options.recordsPerPage, seq++),
      options,
    );
    const control = await runPages(store, service, pages, 0, seq);
    return {
      pages,
      records_per_page: options.recordsPerPage,
      poll: poll.latency,
      completed: poll.last.completed,
      accepted: poll.last.accepted,
      ingest_ms: poll.last.ingest_ms,
      settle_ms: poll.last.settle_ms,
      source_poll_ms: poll.last.source_poll_ms,
      control_completed: control.completed,
      control_accepted: control.accepted,
      control_ingest_ms: control.ingest_ms,
      control_settle_ms: control.settle_ms,
    };
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function runPages(
  store: SqliteAuthorityStore,
  service: IngestionService,
  pages: number,
  recordsPerPage: number,
  seq: number,
): Promise<{
  completed: number;
  accepted: number;
  ingest_ms: number;
  settle_ms: number;
  source_poll_ms: number;
}> {
  const metrics = new SyncMetricsRegistry();
  const runner = new ConnectorRunner(
    new InProcessConnectorInvoker(pollingConnector({
      recordsPerPage,
      pagesPerStream: 1,
    })),
    service,
    store,
    () => new Date().toISOString(),
    undefined,
    metrics,
  );
  let completed = 0;
  let accepted = 0;
  for (let index = 0; index < pages; index += 1) {
    const stream = `R${seq}-${index}`;
    const result = await runner.poll({
      installation_id: BENCH_CONNECTOR,
      stream_key: `channel:${stream}`,
      lease_owner: "sync-perf",
      lease_duration_ms: LEASE_MS,
      cursor: pollCursor(stream, 0).value,
    });
    if (result.status === "completed") {
      completed += 1;
    }
    if (result.status === "completed" || result.status === "retryable_failure") {
      for (const record of result.result.records) {
        if (record.status === "accepted") accepted += 1;
      }
    }
  }
  return {
    completed,
    accepted,
    ingest_ms: lastMs(metrics, "ingest_ms"),
    settle_ms: lastMs(metrics, "settle_ms"),
    source_poll_ms: lastMs(metrics, "source_poll_ms"),
  };
}

function lastMs(
  metrics: SyncMetricsRegistry,
  name: "ingest_ms" | "settle_ms" | "source_poll_ms",
): number {
  const series = metrics.snapshot().find((row) => row.name === name);
  return series?.last ?? 0;
}
