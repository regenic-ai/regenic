import type { ConnectorTimingSample } from "@regenic/connector-contract";
import {
  createLatencyHistogram,
  histogramPercentile,
  isDurationMetricName,
  observeLatency,
  type LatencyHistogram,
} from "./latency-histogram";

export type SyncMetricName =
  | "lease_wait_ms"
  | "source_poll_ms"
  | "ingest_ms"
  | "settle_ms"
  | "work_queue_lag_ms"
  | "freshness_ms"
  | "api_latency_ms"
  | "writer_wait_ms"
  | "connection_wait_ms"
  | "exec_ms"
  | "database_transaction_ms"
  | "wal_bytes"
  | "wal_blocked_by_reader"
  | "connector_slot_wait_ms"
  | "connector_subprocess_ms"
  | "accepted_records"
  | "duplicate_records"
  | "quarantined_records"
  | "retryable_failures"
  | "lease_conflicts"
  | "lease_renewal_errors"
  | "throttled"
  | "source_429"
  | "push_ack_latency_ms"
  | "push_backlog"
  | "push_lag_ms"
  | "push_backpressure"
  | "push_tail_errors"
  | "push_reconcile_ms"
  | "attribute_automation_candidates"
  | "attribute_automation_outbox_lag_ms"
  | "attribute_automation_dispatch_ms";

export interface SyncMetricLabels {
  installation_id?: string;
  stream_key?: string;
  source?: string;
  lane?: string;
  /** Which physical connection recorded the sample, when a lane has more than one. */
  connection?: string;
  operation?: string;
  status?: string;
}

export interface SyncMetricPoint {
  name: SyncMetricName;
  value: number;
  labels?: SyncMetricLabels;
  recorded_at?: string;
}

export interface SyncMetricAggregate {
  name: SyncMetricName;
  labels: SyncMetricLabels;
  count: number;
  sum: number;
  max: number;
  last: number;
  recorded_at: string;
  /** Approximate percentiles on `*_ms` series. Absent on counters. */
  p50?: number;
  p95?: number;
  p99?: number;
}

interface SeriesRow {
  name: SyncMetricName;
  labels: SyncMetricLabels;
  count: number;
  sum: number;
  max: number;
  last: number;
  recorded_at: string;
  histogram?: LatencyHistogram;
}

export interface SyncMetricsSink {
  record(point: SyncMetricPoint): void;
}

export class SyncMetricsRegistry implements SyncMetricsSink {
  private readonly aggregates = new Map<string, SeriesRow>();

  constructor(private readonly maxSeries = 4_096) {}

  record(point: SyncMetricPoint): void {
    if (!Number.isFinite(point.value)) {
      return;
    }
    const labels = stableLabels(point.labels);
    const key = JSON.stringify([point.name, labels]);
    const recordedAt = point.recorded_at ?? new Date().toISOString();
    const current = this.aggregates.get(key);
    if (!current) {
      while (this.aggregates.size >= Math.max(1, this.maxSeries)) {
        const oldest = this.aggregates.keys().next().value;
        if (oldest === undefined) break;
        this.aggregates.delete(oldest);
      }
      const histogram = isDurationMetricName(point.name) ? createLatencyHistogram() : undefined;
      if (histogram) observeLatency(histogram, point.value);
      this.aggregates.set(key, {
        name: point.name,
        labels,
        count: 1,
        sum: point.value,
        max: point.value,
        last: point.value,
        recorded_at: recordedAt,
        ...(histogram ? { histogram } : {}),
      });
      return;
    }
    current.count += 1;
    current.sum += point.value;
    current.max = Math.max(current.max, point.value);
    current.last = point.value;
    current.recorded_at = recordedAt;
    if (current.histogram) observeLatency(current.histogram, point.value);
  }

  snapshot(): SyncMetricAggregate[] {
    return [...this.aggregates.values()]
      .map((row) => seriesSnapshot(row))
      .sort(
        (left, right) =>
          left.name.localeCompare(right.name) ||
          JSON.stringify(left.labels).localeCompare(JSON.stringify(right.labels)),
      );
  }

  clear(): void {
    this.aggregates.clear();
  }
}

function seriesSnapshot(row: SeriesRow): SyncMetricAggregate {
  const percentiles = row.histogram
    ? {
      p50: histogramPercentile(row.histogram, 0.5, row.max),
      p95: histogramPercentile(row.histogram, 0.95, row.max),
      p99: histogramPercentile(row.histogram, 0.99, row.max),
    }
    : {};
  return {
    name: row.name,
    labels: { ...row.labels },
    count: row.count,
    sum: row.sum,
    max: row.max,
    last: row.last,
    recorded_at: row.recorded_at,
    ...percentiles,
  };
}

/** Samples added between two snapshots. One RPC records each metric once. */
export function syncMetricDeltas(
  before: readonly SyncMetricAggregate[],
  after: readonly SyncMetricAggregate[],
): SyncMetricPoint[] {
  const previous = new Map(before.map((row) => [metricKey(row), row]));
  const points: SyncMetricPoint[] = [];
  for (const row of after) {
    const prior = previous.get(metricKey(row));
    const added = row.count - (prior?.count ?? 0);
    if (added <= 0) {
      continue;
    }
    points.push({
      name: row.name,
      value: row.last,
      labels: { ...row.labels },
      recorded_at: row.recorded_at,
    });
  }
  return points;
}

function metricKey(row: Pick<SyncMetricAggregate, "name" | "labels">): string {
  return JSON.stringify([row.name, row.labels]);
}

export const processSyncMetrics = new SyncMetricsRegistry();

export function recordSyncDuration(
  sink: SyncMetricsSink,
  name: Extract<
    SyncMetricName,
    | "lease_wait_ms"
    | "source_poll_ms"
    | "ingest_ms"
    | "settle_ms"
    | "work_queue_lag_ms"
    | "api_latency_ms"
    | "writer_wait_ms"
    | "database_transaction_ms"
  >,
  startedAtMs: number,
  labels?: SyncMetricLabels,
  nowMs = Date.now(),
): void {
  sink.record({
    name,
    // Whole milliseconds when both clocks are Date.now(). Callers that pass
    // performance.now() keep 0.001 ms. Histogram buckets stay on integer edges.
    value: Math.round(Math.max(0, nowMs - startedAtMs) * 1000) / 1000,
    labels,
  });
}

/** Queue wait from the durable due time until a worker claimed the row. */
export function recordWorkQueueLag(
  sink: SyncMetricsSink,
  nextDueAt: string,
  labels?: SyncMetricLabels,
  nowMs = Date.now(),
): void {
  const dueMs = Date.parse(nextDueAt);
  sink.record({
    name: "work_queue_lag_ms",
    value: Math.max(0, Number.isFinite(dueMs) ? nowMs - dueMs : 0),
    labels,
  });
}

/** Effective poll interval. Callers must omit `stream_key` so cardinality stays bounded. */
export function recordPollFreshness(
  sink: SyncMetricsSink,
  idleMs: number,
  labels?: Omit<SyncMetricLabels, "stream_key">,
): void {
  sink.record({
    name: "freshness_ms",
    value: Math.max(0, idleMs),
    labels,
  });
}

/** Age since the last clean push ack; omit when the install has never acked. */
export function recordPushLag(
  sink: SyncMetricsSink,
  lastAckAt: string | undefined,
  labels?: Omit<SyncMetricLabels, "stream_key">,
  nowMs = Date.now(),
): void {
  if (!lastAckAt) {
    return;
  }
  const ackMs = Date.parse(lastAckAt);
  if (!Number.isFinite(ackMs)) {
    return;
  }
  sink.record({
    name: "push_lag_ms",
    value: Math.max(0, nowMs - ackMs),
    labels,
  });
}

export interface ConnectorTimingView {
  source: string;
  slot_wait_max_ms: number;
  subprocess_max_ms: number;
}

export interface ObservationPeak {
  max_ms: number;
  lane?: string;
  connection?: string;
  operation?: string;
}

export interface EngineObservation {
  connector_timing: ConnectorTimingView[];
  connection_wait?: ObservationPeak;
  exec?: ObservationPeak;
  wal_blocked?: ObservationPeak;
}

const connectorTiming = new Map<string, ConnectorTimingSample[]>();

/** Replace the cumulative snapshot for one connector source. An empty list clears it. */
export function noteConnectorTiming(
  source: string,
  samples: readonly ConnectorTimingSample[],
): void {
  const id = source.trim().slice(0, 64);
  if (!id) {
    return;
  }
  const kept = samples.flatMap((sample) => {
    const copied = acceptTimingSample(sample);
    return copied ? [copied] : [];
  }).slice(0, 32);
  if (kept.length === 0) {
    connectorTiming.delete(id);
    return;
  }
  connectorTiming.set(id, kept);
}

export function clearConnectorTiming(): void {
  connectorTiming.clear();
}

export function connectorTimingSummary(): ConnectorTimingView[] {
  return [...connectorTiming.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([source, samples]) => {
      if (!samples.some((sample) => sample.count > 0)) {
        return [];
      }
      return [{
        source,
        slot_wait_max_ms: maxSeries(samples, "slot_wait"),
        subprocess_max_ms: maxSeries(samples, "subprocess"),
      }];
    });
}

/** Latest connector snapshots, already aggregated. Do not pass them through `record`. */
export function connectorTimingAggregates(
  recordedAt = new Date().toISOString(),
): SyncMetricAggregate[] {
  const rows: SyncMetricAggregate[] = [];
  for (const [source, samples] of [...connectorTiming.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    for (const sample of samples) {
      rows.push({
        name: sample.series === "slot_wait" ? "connector_slot_wait_ms" : "connector_subprocess_ms",
        labels: { source, ...(sample.lane ? { lane: sample.lane } : {}) },
        count: sample.count,
        sum: sample.sum_ms,
        max: sample.max_ms,
        last: sample.last_ms,
        recorded_at: recordedAt,
      });
    }
  }
  return rows;
}

export function engineObservation(
  metrics: readonly SyncMetricAggregate[] = processSyncMetrics.snapshot(),
): EngineObservation {
  const connectionWait = peakOf(metrics, "connection_wait_ms");
  const exec = peakOf(metrics, "exec_ms");
  const walBlocked = peakOf(metrics, "wal_blocked_by_reader");
  return {
    connector_timing: connectorTimingSummary(),
    ...(connectionWait ? { connection_wait: connectionWait } : {}),
    ...(exec ? { exec } : {}),
    ...(walBlocked ? { wal_blocked: walBlocked } : {}),
  };
}

function acceptTimingSample(sample: ConnectorTimingSample): ConnectorTimingSample | undefined {
  if (sample.series !== "slot_wait" && sample.series !== "subprocess") {
    return undefined;
  }
  const count = finiteCount(sample.count);
  const sum = finiteMs(sample.sum_ms);
  const max = finiteMs(sample.max_ms);
  const last = finiteMs(sample.last_ms);
  if (count === undefined || sum === undefined || max === undefined || last === undefined) {
    return undefined;
  }
  const lane = sample.lane?.trim().slice(0, 64);
  return {
    series: sample.series,
    ...(lane ? { lane } : {}),
    count,
    sum_ms: sum,
    max_ms: max,
    last_ms: last,
  };
}

function finiteCount(value: number): number | undefined {
  if (!Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

function finiteMs(value: number): number | undefined {
  if (!Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return value;
}

function maxSeries(
  samples: readonly ConnectorTimingSample[],
  series: ConnectorTimingSample["series"],
): number {
  return samples.reduce(
    (max, sample) => sample.series === series ? Math.max(max, sample.max_ms) : max,
    0,
  );
}

function peakOf(
  metrics: readonly SyncMetricAggregate[],
  name: SyncMetricName,
): ObservationPeak | undefined {
  let best: SyncMetricAggregate | undefined;
  for (const row of metrics) {
    if (row.name !== name || !(row.max > 0)) {
      continue;
    }
    if (!best || row.max > best.max) {
      best = row;
    }
  }
  if (!best) {
    return undefined;
  }
  const lane = best.labels.lane?.trim();
  const connection = best.labels.connection?.trim();
  const operation = best.labels.operation?.trim();
  return {
    max_ms: best.max,
    ...(lane ? { lane } : {}),
    ...(connection ? { connection } : {}),
    ...(operation ? { operation } : {}),
  };
}

function stableLabels(labels?: SyncMetricLabels): SyncMetricLabels {
  if (!labels) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(labels)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .sort(([left], [right]) => left.localeCompare(right)),
  ) as SyncMetricLabels;
}
