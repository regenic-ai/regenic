import { measureSamples, memoryClock, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import {
  InProcessConnectorInvoker,
  MemorySyncStore,
  SyncEngine,
  validateIngestBatch,
} from "@regenic/domain";
import { pollCursor, pollingConnector } from "./source";

export interface SteadyMeasurement {
  streams: number;
  ticks: number;
  live_rate: number;
  tick: LatencyStats;
  accepted: number;
  freshness_ms: number;
  control_accepted: number;
}

export async function measureSteady(
  streams: number,
  options: SampleOptions & { ticks?: number; liveRate?: number; recordsPerTick?: number },
): Promise<SteadyMeasurement> {
  const ticks = options.ticks ?? 2;
  const liveRate = options.liveRate ?? 1;
  const recordsPerTick = options.recordsPerTick ?? 1;
  const tick = await measureSamples(
    () => runTicks(streams, ticks, liveRate, recordsPerTick),
    options,
  );
  const control = await runTicks(0, ticks, liveRate, recordsPerTick);
  return {
    streams,
    ticks,
    live_rate: liveRate,
    tick: tick.latency,
    accepted: tick.last.accepted,
    freshness_ms: tick.last.freshness_ms,
    control_accepted: control.accepted,
  };
}

async function runTicks(
  streams: number,
  ticks: number,
  liveRate: number,
  recordsPerTick: number,
): Promise<{ accepted: number; freshness_ms: number }> {
  const clock = memoryClock();
  const store = new MemorySyncStore();
  const engine = new SyncEngine(store, { now: () => clock.nowIso() });
  const invoker = new InProcessConnectorInvoker(pollingConnector({
    recordsPerPage: recordsPerTick,
    pagesPerStream: ticks,
  }));
  let accepted = 0;
  const ingestedAt = clock.nowMs();
  for (let tick = 0; tick < ticks; tick += 1) {
    for (let index = 0; index < streams; index += 1) {
      const stream = `C${index}`;
      const result = await invoker.poll(pollCursor(stream, tick));
      const checked = validateIngestBatch(result.batch);
      if (!checked.success) continue;
      accepted += result.batch.records.length;
      await engine.rememberResult({
        installation_id: "install-1",
        stream_key: `channel:${stream}`,
        thread_id: `slack:${stream}`,
        older: false,
        media: false,
        accepted_count: result.batch.records.length,
        quarantined_count: 0,
        has_more: result.has_more === true,
        next_live_cursor: result.next_cursor,
        poll_hint: result.poll_hint,
        cursor_kind: "live",
        now: clock.nowIso(),
      });
    }
    clock.advance(Math.max(1, Math.round(60_000 / liveRate)));
  }
  return {
    accepted,
    freshness_ms: streams === 0 ? 0 : clock.nowMs() - ingestedAt,
  };
}
