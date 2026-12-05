import type { SyncMetricAggregate, SyncMetricName } from "@regenic/domain";

const LARK_TIMING_KEY = Symbol.for("regenic.larkTiming");

interface LarkTimingRow {
  slot: string;
  count: number;
  sum_ms: number;
  max_ms: number;
  last_ms: number;
}

interface PublishedLarkTiming {
  slot_wait: LarkTimingRow[];
  subprocess: LarkTimingRow[];
}

export interface LarkTimingSummary {
  slot_wait_max_ms: number;
  subprocess_max_ms: number;
}

function readPublishedLarkTiming(): PublishedLarkTiming {
  const value = (globalThis as Record<symbol, Partial<PublishedLarkTiming> | undefined>)[
    LARK_TIMING_KEY
  ];
  return {
    slot_wait: Array.isArray(value?.slot_wait) ? value.slot_wait : [],
    subprocess: Array.isArray(value?.subprocess) ? value.subprocess : [],
  };
}

export function larkTimingSummary(): LarkTimingSummary {
  const published = readPublishedLarkTiming();
  return {
    slot_wait_max_ms: maxOf(published.slot_wait),
    subprocess_max_ms: maxOf(published.subprocess),
  };
}

/** Slot wait and child-process time, in the same shape as the other sync metrics. */
export function larkTimingMetrics(recordedAt = new Date().toISOString()): SyncMetricAggregate[] {
  const published = readPublishedLarkTiming();
  return [
    ...published.slot_wait.map((row) => toAggregate("lark_slot_wait_ms", row, recordedAt)),
    ...published.subprocess.map((row) => toAggregate("lark_subprocess_ms", row, recordedAt)),
  ];
}

function maxOf(rows: readonly LarkTimingRow[]): number {
  return rows.reduce((max, row) => Math.max(max, finite(row.max_ms)), 0);
}

function toAggregate(
  name: SyncMetricName,
  row: LarkTimingRow,
  recordedAt: string,
): SyncMetricAggregate {
  const last = finite(row.last_ms);
  return {
    name,
    labels: { lane: row.slot },
    count: finite(row.count),
    sum: finite(row.sum_ms),
    max: finite(row.max_ms),
    last,
    recorded_at: recordedAt,
  };
}

function finite(value: number): number {
  return Number.isFinite(value) ? value : 0;
}
